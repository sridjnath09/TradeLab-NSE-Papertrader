"""Strategy trade ideas: read the market (daily trend, OI positioning, futures build-up, implied vs realised
volatility), then build defined-risk option strategies with strikes at the OI walls and rank them.

Probability of profit uses a lognormal price at the ATM implied volatility, the same model as the builder. With
fair option prices a higher POP always comes with a worse reward-to-risk, so POP alone is never the ranking: the
score mixes POP, reward-to-risk and how well the strategy fits the market reading. This is analysis, not advice."""
from __future__ import annotations

import datetime as dt
import math

import numpy as np

from api import analysis, instruments as ins, scanner_api, strategy
from api.payoff import stats as _stats
from api.cache import ttl_cache
from api.trading import OrderError
from scanner import data

MIN_DAYS = 1.5          # skip an expiry with less than this left: expiry-day gamma makes every reading noisy


def _days_left(expiry: dt.date, mcx: bool) -> float:
    end = dt.datetime.combine(expiry, dt.time(23, 30) if mcx else dt.time(15, 30))
    return max(0.0, (end - dt.datetime.now()).total_seconds() / 86400)


def _hv20(key: str) -> float | None:
    """Annualised close-to-close volatility of the last 20 sessions, in %."""
    try:
        c = data.daily([key])[key].close.astype(float).tail(21)
    except Exception:
        return None
    r = np.diff(np.log(c.values))
    return float(r.std(ddof=1) * math.sqrt(252) * 100) if len(r) >= 10 else None


# ---------------- market reading ----------------
def _reading(r: dict, o: dict, hv: float | None) -> dict:
    """Combine trend, OI and futures into a view, keeping every reason so the UI can show its working."""
    why, pts = [], 0.0
    sig = analysis.daily_signal(r["key"])
    score = sig.get("D")
    if score is not None:
        p = 2 if score >= 45 else 1 if score >= 15 else -2 if score <= -45 else -1 if score <= -15 else 0
        pts += p
        why.append(dict(k="Daily trend", v=f"{analysis.signal(score)} (score {score:+d})", p=p))
    pcr = o.get("pcr")
    if pcr:
        p = 0.5 if 1.1 <= pcr <= 1.5 else -0.5 if pcr < 0.75 else 0
        pts += p
        why.append(dict(k="OI put-call ratio", v=f"{pcr:.2f}: {o.get('pcr_note') or 'balanced'}", p=p))
    bias = (o.get("oi_bias") or "").split(":")[0]
    p = 1 if bias == "Bullish" else -1 if bias == "Bearish" else 0
    pts += p
    why.append(dict(k="Today's OI change near ATM", v=o.get("oi_bias") or "—", p=p))
    fut = next((f for f in o.get("futures") or [] if f["window"] == "Today"), None)
    if fut and fut.get("label") and fut["label"] != "—":
        p = {"Long build-up": 0.5, "Short covering": 0.25, "Short build-up": -0.5, "Long unwinding": -0.25}.get(fut["label"], 0)
        pts += p
        why.append(dict(k="Futures today", v=fut["label"], p=p))
    view = "Bullish" if pts >= 1.5 else "Bearish" if pts <= -1.5 else "Neutral"
    iv = o.get("atm_iv") or 0
    ratio = iv / hv if iv and hv else None
    vol = "rich" if ratio and ratio >= 1.15 else "cheap" if ratio and ratio <= 0.9 else "fair"
    return dict(view=view, points=pts, why=why, trend=score, iv=iv, hv=hv, iv_hv=ratio, vol=vol)


# ---------------- candidates ----------------
def _near(strikes: list[float], x: float) -> float:
    return min(strikes, key=lambda k: abs(k - x))


def _candidates(o: dict, spot: float, step: float, sigma_pts: float) -> list[tuple[str, str, list[tuple], str]]:
    """(template name, view, legs as (side, opt, strike, lots), strike logic). Short strikes sit at the OI walls
    when those are on the right side of the price, otherwise about 0.6σ away; wings are ~0.5σ further out."""
    strikes = [r["strike"] for r in o["rows"]]
    atm = _near(strikes, spot)
    wing = max(step, round(0.5 * sigma_pts / step) * step)
    cw = next((w["strike"] for w in o.get("call_walls") or [] if w["strike"] > spot), None)
    pw = next((w["strike"] for w in o.get("put_walls") or [] if w["strike"] < spot), None)
    sc = cw or _near(strikes, spot + 0.6 * sigma_pts)
    sp = pw or _near(strikes, spot - 0.6 * sigma_pts)
    sc_why = f"call wall {cw:,.0f}" if cw else "~0.6σ above spot"
    sp_why = f"put wall {pw:,.0f}" if pw else "~0.6σ below spot"
    up1, dn1 = _near(strikes, spot + sigma_pts), _near(strikes, spot - sigma_pts)
    return [
        ("Bull Put Spread", "Bullish", [("SELL", "PE", sp, 1), ("BUY", "PE", sp - wing, 1)], f"sell at the {sp_why} (support), buy {wing:,.0f} lower"),
        ("Bull Call Spread", "Bullish", [("BUY", "CE", atm, 1), ("SELL", "CE", cw or up1, 1)], f"buy ATM, sell at the {'call wall' if cw else '1σ target'} {(cw or up1):,.0f}"),
        ("Buy Call", "Bullish", [("BUY", "CE", atm, 1)], "ATM call"),
        ("Bear Call Spread", "Bearish", [("SELL", "CE", sc, 1), ("BUY", "CE", sc + wing, 1)], f"sell at the {sc_why} (resistance), buy {wing:,.0f} higher"),
        ("Bear Put Spread", "Bearish", [("BUY", "PE", atm, 1), ("SELL", "PE", pw or dn1, 1)], f"buy ATM, sell at the {'put wall' if pw else '1σ target'} {(pw or dn1):,.0f}"),
        ("Buy Put", "Bearish", [("BUY", "PE", atm, 1)], "ATM put"),
        ("Iron Condor", "Neutral", [("SELL", "CE", sc, 1), ("BUY", "CE", sc + wing, 1), ("SELL", "PE", sp, 1), ("BUY", "PE", sp - wing, 1)],
         f"short strikes at the {sc_why} and {sp_why}, wings {wing:,.0f} beyond"),
        ("Iron Butterfly", "Neutral", [("SELL", "CE", atm, 1), ("SELL", "PE", atm, 1), ("BUY", "CE", atm + 2 * wing, 1), ("BUY", "PE", atm - 2 * wing, 1)],
         f"sell ATM straddle, wings {2 * wing:,.0f} away"),
        ("Long Straddle", "Volatile", [("BUY", "CE", atm, 1), ("BUY", "PE", atm, 1)], "ATM call + put"),
    ]


SELLING = {"Bull Put Spread", "Bear Call Spread", "Iron Condor", "Iron Butterfly"}
BUYING = {"Buy Call", "Buy Put", "Long Straddle", "Bull Call Spread", "Bear Put Spread"}


def _fit(strategy_view: str, market_view: str, points: float) -> float:
    if strategy_view == market_view:
        return 1.0
    if market_view == "Neutral":
        lean = "Bullish" if points > 0.5 else "Bearish" if points < -0.5 else None
        return 0.6 if strategy_view == lean else 0.35 if strategy_view == "Volatile" else 0.25
    return 0.4 if strategy_view == "Neutral" else 0.0


@ttl_cache(120)
def ideas(symbol: str) -> dict:
    r = ins.row(symbol)
    if not r:
        raise OrderError("Unknown instrument")
    key = ins.option_key(r)
    mcx = r["segment"] == "Commodity"
    exps = ins.expiries(key)[:4]
    exp = next((e for e in exps if _days_left(e, mcx) >= MIN_DAYS), exps[0] if exps else None)
    if not exp:
        raise OrderError("No options listed")
    o = scanner_api.options(symbol, exp.isoformat(), 25)
    if o.get("error"):
        raise OrderError(o["error"])
    spot, iv = o["spot"], (o.get("atm_iv") or 0) / 100
    days = _days_left(exp, mcx)
    T = days / 365
    sigma_pts = spot * iv * math.sqrt(T) if iv else spot * (o.get("move_pct") or 1) / 100
    rows = {x["strike"]: x for x in o["rows"]}
    strikes = sorted(rows)
    step = float(np.median(np.diff(strikes))) if len(strikes) > 1 else 1.0
    lot = ins.market.lot_size(key)
    first = next((x[s]["key"] for x in o["rows"] for s in ("CE", "PE") if x[s].get("key")), "")
    units = lot * ins.contract_mult(first)
    rd = _reading(r, o, _hv20(r["key"]))

    out = []
    for name, view, raw, logic in _candidates(o, spot, step, sigma_pts):
        fit = _fit(view, rd["view"], rd["points"])
        if fit <= 0:
            continue
        legs, ok = [], True
        for side, opt, k, lots in raw:
            k = _near(strikes, k)
            leg = rows[k][opt]
            if not leg.get("ltp") or not leg.get("key"):
                ok = False
                break
            legs.append(dict(side=side, opt=opt, strike=k, lots=lots, price=float(leg["ltp"]), key=leg["key"], expiry=exp.isoformat()))
        strikes_used = {(g["opt"], g["strike"]) for g in legs}
        if not ok or len(strikes_used) < len(legs):         # wings collapsed onto the short strike at the chain edge
            continue
        st = _stats(legs, spot, units, iv, T)
        if st["unlimited_loss"]:
            continue
        vol_adj = (0.08 if rd["vol"] == "rich" else -0.08 if rd["vol"] == "cheap" else 0) * (1 if name in SELLING else -1 if name in BUYING else 0)
        rr = min(st["rr"], 3) / 3 if st["rr"] is not None else (0.6 if st["open_profit"] else 0)
        score = 100 * (0.40 * (st["pop"] or 0) + 0.25 * rr + 0.35 * fit + vol_adj)
        why = [f"Strikes: {logic}."]
        vs = f"IV {rd['iv']:.1f}% vs 20-day realised {rd['hv']:.1f}%" if rd["hv"] else ""
        if name in SELLING:
            why.append("Sells premium, so time decay works for you." + (
                f" Options look rich ({vs}): a plus for selling." if rd["vol"] == "rich" else
                f" But options look cheap ({vs}): you're paid less than recent moves suggest." if rd["vol"] == "cheap" else ""))
        elif name in BUYING:
            why.append("Buys premium, so time decay works against you." + (
                f" Options look cheap ({vs}): a plus for buying." if rd["vol"] == "cheap" else
                f" But options look rich ({vs}): you're paying up." if rd["vol"] == "rich" else ""))
        out.append(dict(name=name, view=view, fit=fit, score=round(score, 1), legs=[{k: v for k, v in g.items() if k != "key"} for g in legs],
                        _keys=[g["key"] for g in legs], why=why, **st))

    out.sort(key=lambda x: -x["score"])
    out = out[:5]
    for x in out:                                              # margin only for what we show
        if any(g["side"] == "SELL" for g in x["legs"]):
            try:
                x["margin"] = _margin(tuple((k, g["side"], g["lots"]) for k, g in zip(x["_keys"], x["legs"])), lot)
            except Exception:
                x["margin"] = None
        else:
            x["margin"] = -x["net"]
        x["roi"] = 100 * x["max_profit"] / x["margin"] if x.get("margin") and not x["open_profit"] else None
        x.pop("_keys")
    cw, pw = (o.get("call_walls") or [{}])[0].get("strike"), (o.get("put_walls") or [{}])[0].get("strike")
    return dict(symbol=symbol, segment=r["segment"], root=ins.root(r["symbol"], r["segment"]), expiry=exp.isoformat(),
                days=round(days, 1), spot=spot, lot=lot, reading=rd, call_wall=cw, put_wall=pw, max_pain=o.get("max_pain"),
                move_pct=o.get("move_pct"), sigma_pts=sigma_pts, ideas=out,
                as_of=dt.datetime.now().strftime("%H:%M"))


@ttl_cache(300)
def _margin(legs: tuple, lot: int) -> float:
    return strategy._basket_margin([dict(key=k, side=s, lots=n, lot=lot) for k, s, n in legs], "NRML")
