"""Stock option ideas: the stock-futures engine's long / short signals (scanner.futures), each turned into an option
BUY (a call for a long, a put for a short) with a full plan. Only option buying: the most you can lose is the premium,
and no margin is blocked, which suits a small account.

For the best few signals only, and only while the page is open, one option chain per stock is fetched (nothing runs in
the background). Per pick:
  expiry   the nearest monthly expiry with at least MIN_DAYS calendar days left (the plan can last 10 sessions)
  strike   slightly in the money, |delta| ~ 0.55: moves with the stock, decays slower than out-of-the-money options
  levels   the trade is driven by the STOCK's levels (entry trigger, stop, T1, T2 from the futures engine); the option
           premium at each level is estimated with Black-Scholes at today's IV after the typical holding time, so the
           numbers include time decay but assume IV stays where it is
  spread   a cheaper alternative: buy the same strike, sell the strike nearest the stock's T2 (capped profit)
  checks   bid/ask spread, volume and open interest at the strike; IV vs the stock's 20-day realised volatility
Odds and holding time are the stock signal's record from the replay; options were NOT backtested (no option history is
stored): their result also depends on IV changes and decay.
"""
from __future__ import annotations

import datetime as dt
import logging
import math

import numpy as np
import pandas as pd

from api.cache import ttl_cache
import market
from scanner import data, futures, oi, universe

log = logging.getLogger("options_ideas")
MIN_DAYS = 20                 # calendar days left at entry: room for 10 sessions plus a cushion against late decay
TARGET_DELTA = 0.55
RATE = 0.065                  # risk-free rate for the estimates (Indian T-bill area)
MAX_SPREAD = 0.05             # bid/ask spread above 5% of the premium = hard to trade
CANDIDATES = 8                # signals checked (chains fetched) to end up with the top 5 usable ones


def _ncdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def bs_price(spot: float, strike: float, days: float, iv: float, side: str, r: float = RATE) -> float:
    """Black-Scholes value of a European call/put (stock options settle at expiry; close enough for planning)."""
    t = max(days, 0.0) / 365
    intrinsic = max(0.0, spot - strike) if side == "CE" else max(0.0, strike - spot)
    if t <= 0 or iv <= 0:
        return intrinsic
    sd = iv * math.sqrt(t)
    d1 = (math.log(spot / strike) + (r + iv * iv / 2) * t) / sd
    d2 = d1 - sd
    if side == "CE":
        return spot * _ncdf(d1) - strike * math.exp(-r * t) * _ncdf(d2)
    return strike * math.exp(-r * t) * _ncdf(-d2) - spot * _ncdf(-d1)


def _hv20(key: str) -> float | None:
    d = data.daily([key]).get(key)
    if d is None or len(d) < 25:
        return None
    r = np.log(d.close.astype(float)).diff().tail(20)
    return float(r.std() * math.sqrt(252))


def _num(x) -> float | None:
    try:
        v = float(x)
        return v if np.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _stock_source(p: dict) -> dict:
    lot = next((c["lot"] for c in _futures().get(p["symbol"], [])), None)
    return dict(expiries=universe.option_expiries(p["key"]), chain=lambda e: oi.chain(p["key"], e), lot=lot, mult=1.0,
                min_days=MIN_DAYS, hv=lambda: _hv20(p["key"]), ref=None, is_open=lambda: market.market_open("NSE"))


def plan(p: dict, today: dt.date | None = None, src: dict | None = None) -> dict | None:
    """One signal -> an option-buy plan, or None when no tradable option exists.
    src (default: the stock's own) gives expiries, chain(expiry) -> (underlying price, chain frame), lot, mult (rupees per
    point per unit, MCX), min_days, hv() and ref: the price the signal's levels are quoted in (MCX signals come from the
    front-month series; the option's own futures month can differ, so levels are shifted by the gap)."""
    today = today or dt.date.today()
    src = src or _stock_source(p)
    exps = [e for e in src["expiries"] if (e - today).days >= src["min_days"]]
    if not exps:
        return None
    exp = exps[0]
    spot, ch = src["chain"](exp)
    if ch is None or ch.empty:
        return None
    side = "CE" if p["side"] > 0 else "PE"
    pick = oi.suggest_option(ch, p["side"], src["lot"], TARGET_DELTA)
    if not pick or not pick.get("key"):
        return None
    shift = float(spot) - src["ref"] if src.get("ref") else 0.0
    lv = {n: p[n] + shift for n in ("entry", "stop", "t1", "t2")}
    row = ch[ch.strike == pick["strike"]].iloc[0]
    bid, ask, ltp = _num(row[f"{side}_bid"]), _num(row[f"{side}_ask"]), _num(row[f"{side}_ltp"])
    prem = ask or ltp
    if not prem:
        return None
    mid = (bid + ask) / 2 if bid and ask else prem
    spread_pct = (ask - bid) / mid if bid and ask and mid else None
    iv = (_num(row[f"{side}_iv"]) or 0) / 100
    days = (exp - today).days
    hold = float(p.get("hold_med") or 6)
    cal = lambda sessions: max(0.0, days - sessions * 7 / 5)   # calendar days left after n sessions
    k = float(pick["strike"])
    if iv <= 0:                                                # no IV from the exchange: back it out of the price
        lo, hi = 0.01, 3.0
        for _ in range(60):
            m = (lo + hi) / 2
            lo, hi = (m, hi) if bs_price(float(spot), k, days, m, side) < prem else (lo, m)
        iv = (lo + hi) / 2
    # premium when the underlying reaches each level: entry within ~1 session, a stop typically halfway through the
    # hold, targets after the typical hold (time decay included; IV assumed unchanged)
    est = dict(entry=round(bs_price(lv["entry"], k, cal(1), iv, side), 2), stop=round(bs_price(lv["stop"], k, cal(hold / 2), iv, side), 2),
               t1=round(bs_price(lv["t1"], k, cal(hold), iv, side), 2), t2=round(bs_price(lv["t2"], k, cal(hold), iv, side), 2))
    lot = int(pick["lot"] or 1)
    units = lot * float(src.get("mult") or 1.0)                # rupees per 1 point of premium, for one lot
    base = est["entry"]                                         # what the plan is measured from
    risk = max(0.0, base - est["stop"])
    hv = src["hv"]()
    # debit spread: sell the strike nearest T2, beyond the bought strike
    beyond = ch[(ch.strike > k) if side == "CE" else (ch.strike < k)]
    spread = None
    if len(beyond):
        far = beyond.loc[(beyond.strike - lv["t2"]).abs().idxmin()]
        sell_px = _num(far[f"{side}_bid"]) or _num(far[f"{side}_ltp"])
        if sell_px:
            width = abs(float(far.strike) - k)
            debit = max(0.01, prem - sell_px)
            spread = dict(sell_strike=float(far.strike), sell_key=far[f"{side}_key"], sell_premium=sell_px, debit=round(debit, 2),
                          max_profit=round(width - debit, 2), cost_lot=round(debit * units), max_profit_lot=round((width - debit) * units),
                          breakeven=round(k + debit if side == "CE" else k - debit, 2))
    vol, oi_ = _num(row[f"{side}_volume"]) or 0, _num(row[f"{side}_oi"]) or 0
    warn = []
    live = src["is_open"]()
    if live and (spread_pct is None or spread_pct > MAX_SPREAD):        # after hours the quotes are stale: not judged
        warn.append("wide bid/ask: use a limit order near the middle" if spread_pct else "no live bid/ask")
    if live and vol == 0:
        warn.append("no trades today at this strike")
    if hv and iv > 1.3 * hv:
        warn.append(f"options look expensive (IV {100 * iv:.0f}% vs {100 * hv:.0f}% realised)")
    return dict(contract=dict(key=pick["key"], symbol=f"{p['symbol']} {exp:%d %b} {k:g} {side}", expiry=exp.isoformat(),
                              days_left=days, strike=k, side=side, lot=lot, mult=float(src.get("mult") or 1.0)),
                spot=float(spot), shift=round(shift, 2), levels={n: round(v, 2) for n, v in lv.items()},
                premium=round(prem, 2), bid=bid, ask=ask, ltp=ltp,
                spread_pct=None if spread_pct is None else round(100 * spread_pct, 1),
                iv=round(100 * iv, 1), hv20=None if hv is None else round(100 * hv, 1),
                delta=_num(pick["delta"]), theta=_num(pick["theta"]), volume=vol, oi=oi_,
                est=est, hold_days=round(hold),
                per_lot=dict(cost=round(base * units), now=round(prem * units), risk=round(risk * units), t1=round((est["t1"] - base) * units),
                             t2=round((est["t2"] - base) * units), theta=round((_num(pick["theta"]) or 0) * units)),
                stop_pct=round(100 * risk / base) if base else None,
                t1_pct=round(100 * (est["t1"] - base) / base) if base else None,
                t2_pct=round(100 * (est["t2"] - base) / base) if base else None, quotes_live=live,
                breakeven=round(k + base if side == "CE" else k - base, 2),
                spread=spread, warnings=warn, tradable=not warn or warn == [w for w in warn if w.startswith("options look")])


@ttl_cache(6 * 3600)
def _futures() -> dict:
    from api import instruments as ins
    return ins.futures_list()["Stock futures"]


@ttl_cache(120)
def picks(asof: float) -> dict:
    """Top signals -> option plans (chains fetched for at most CANDIDATES stocks; cached 2 minutes)."""
    res = futures.state()["result"]
    if not res or res["asof"] != asof:
        return dict(rows=[], checked=0)
    out, checked = [], 0
    for p in sorted(res["picks"], key=lambda x: -x["score"])[:CANDIDATES]:
        checked += 1
        try:
            x = plan(p)
        except data.Throttled:
            raise
        except Exception as e:
            log.warning("option plan %s: %s", p["symbol"], e)
            x = None
        if x:
            out.append({**p, "option": x})
    out.sort(key=lambda r: (not r["option"]["tradable"], -r["score"]))        # liquid ones first, then by score
    return dict(rows=out[:futures.TOP], checked=checked, skipped=checked - len(out))
