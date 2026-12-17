"""MCX option ideas for Crude oil and Natural gas, in the style of the stock option ideas.

Signal: the stock-futures rules (scanner.futures.features, commodity=True: trend, ADX, the 1.5-ATR stop 1–6% away and
the same entry variant the stock engine selected out of sample; the stock-only rules - strength vs Nifty, ₹ turnover -
are left out) on each commodity's continuous front-month futures history (scanner.mcx.stitch, ~1.7 years). The same
rules are replayed on that history for the odds, which rest on few trades: the page shows how many.

Option: bought, never sold (a call for a long signal, a put for a short one), via api.options_ideas.plan: first monthly
expiry at least MIN_DAYS away, |delta| ~ 0.55, premiums at the futures levels by Black-Scholes at today's IV. MCX options
settle on the futures of their own month, so the signal's levels (front-month series) are shifted by the price gap.

Only two markets, so on most days at least one has no signal: it is then shown as "not yet", with the rules it misses.
Chains are fetched only when the page asks (cached 5 minutes); the replay itself is cheap (two price series).
"""
from __future__ import annotations

import datetime as dt
import logging
import math

import numpy as np
import pandas as pd

import market
from api import instruments as ins, options_ideas
from api.cache import ttl_cache
from scanner import data, futures, oi, swing, universe

log = logging.getLogger("mcx_options")
MIN_DAYS = 15                       # MCX option months expire mid-month: a 10-session plan needs at least this
MIN_N = 20                          # fewer past signals than this: no odds shown (too few to mean anything)
RULE_LABEL = dict(futures.RULES) | {"risk": "Stop 1–10% from the entry (1.5 ATR; commodities swing wider than stocks)"}
SHOWN = ("trend", "adx", "risk")    # the rules that apply to commodities


def _history() -> tuple[pd.DataFrame, dict]:
    uni = universe.build()
    rows = {r.symbol: r for r in uni[uni.segment == "Commodity"].itertuples()}
    keys = [r.key for r in rows.values()]
    hist = data.daily(keys + [futures.NIFTY])
    return hist.get(futures.NIFTY, pd.DataFrame()), {s: (r, hist.get(r.key)) for s, r in rows.items()}


def _variant() -> str:
    res = futures.state()["result"]
    v = (res or {}).get("chosen") or "pullback"
    return "breakout" if v == "bo_mkt" else v          # Nifty's trend doesn't apply to commodities


def replay() -> dict:
    """Signals and outcomes on both commodities' history, for the chosen entry rule (and all rules, for reference)."""
    nifty, series = _history()
    variant = _variant()
    rows, lasts = [], {}
    for sym, (u, df) in series.items():
        if df is None or len(df) < futures.WARMUP + 20:
            continue
        o, h, l, c = (df[x].to_numpy(float) for x in ("open", "high", "low", "close"))
        for s, d in futures.features(df, nifty, commodity=True).items():
            lasts[(sym, s)] = d.iloc[-1]
            for j in np.flatnonzero(d.v_breakout.to_numpy() | d.v_pullback.to_numpy()):
                r = d.iloc[j]
                sim = futures.simulate(o[j + 1:], h[j + 1:], l[j + 1:], c[j + 1:], s, r.entry, r.stop, r.t1, r.t2)
                rows.append(dict(symbol=sym, key=u.key, side=s, date=d.index[j], score=float(r.score), entry=float(r.entry),
                                 stop=float(r.stop), t1=float(r.t1), t2=float(r.t2), risk_pct=float(r.risk_pct),
                                 breakout=bool(r.v_breakout), pullback=bool(r.v_pullback), status=sim["status"], r=sim["r"],
                                 half=sim["half"], held=(sim["exit_i"] - sim["fill_i"] + 1) if sim["exit_i"] is not None else None))
    setups = pd.DataFrame(rows)
    last_day = max((df.index[-1] for _, df in series.values() if df is not None and len(df)), default=None)
    past = setups[setups.date < last_day] if len(setups) else setups
    mine = past[past[variant]] if len(past) else past
    stats = dict(all=swing._stats(mine), long=swing._stats(mine[mine.side == 1]) if len(mine) else dict(n=0),
                 short=swing._stats(mine[mine.side == -1]) if len(mine) else dict(n=0),
                 by_symbol={sym: swing._stats(mine[mine.symbol == sym]) if len(mine) else dict(n=0) for sym in series},
                 variants={v: swing._stats(past[past[v]]) if len(past) else dict(n=0) for v in ("breakout", "pullback")})
    return dict(setups=setups, lasts=lasts, series=series, variant=variant, stats=stats, last_day=last_day,
                history_from=min((df.index[futures.WARMUP] for _, df in series.values() if df is not None and len(df) > futures.WARMUP),
                                 default=last_day))


def _hv(df: pd.DataFrame) -> float | None:
    r = np.log(df.close.astype(float)).diff().tail(20)
    return float(r.std() * math.sqrt(252)) if len(r.dropna()) >= 15 else None


def _source(sym: str, u, df: pd.DataFrame) -> dict:
    okey = ins.option_key(ins.row(sym))
    lot = market.lot_size(okey)
    src = dict(expiries=ins.expiries(okey), lot=lot, mult=1.0, min_days=MIN_DAYS, hv=lambda: _hv(df),
               ref=None, is_open=lambda: market.market_open("MCX"))
    q = data.quotes([u.key]).get(u.key) or {}
    src["ref"] = q.get("ltp") or float(df.close.iloc[-1])      # the front month now: the signal's levels are in its terms

    def chain(exp):
        spot, ch = oi.chain(u.key, exp)
        first = next((k for k in ch.get("CE_key", pd.Series(dtype=object)).dropna()), None) if len(ch) else None
        if first:
            src["mult"] = ins.contract_mult(first)               # rupees per point per unit (MCX quotes per barrel / mmBtu)
        return spot, ch
    src["chain"] = chain
    return src


@ttl_cache(300)
def ideas() -> dict:
    rp = replay()
    st, out = rp["stats"], []
    for sym, (u, df) in rp["series"].items():
        if df is None or not len(df):
            continue
        best = None
        for s in (1, -1):
            r = rp["lasts"].get((sym, s))
            if r is None:
                continue
            if bool(r[f"v_{rp['variant']}"]) and r.name == rp["last_day"]:
                best = (s, r, True)
                break
            passed = sum(bool(r[f"g_{g}"]) for g in SHOWN) + bool(r[f"v_{rp['variant']}"])
            if best is None or passed > best[3]:
                best = (s, r, False, passed)
        if best is None:
            continue
        s, r, signal = best[0], best[1], best[2]
        own = st["by_symbol"].get(sym, dict(n=0))
        side_st = st["long" if s > 0 else "short"]
        base = dict(symbol=sym, key=u.key, side=s, signal=signal, score=float(r.score), close=float(r.close),
                    entry=float(r.entry), stop=float(r.stop), t1=float(r.t1), t2=float(r.t2), risk_pct=float(r.risk_pct),
                    adx=float(r.adx), rsi=float(r.rsi), signal_date=rp["last_day"].date().isoformat(),
                    missing=[RULE_LABEL[g] for g in SHOWN if not bool(r[f"g_{g}"])] + ([] if bool(r[f"v_{rp['variant']}"]) else [futures.VARIANTS[rp["variant"]]]),
                    pop=side_st.get("pop") if side_st.get("n", 0) >= MIN_N else None, pop_lo=side_st.get("pop_lo") if side_st.get("n", 0) >= MIN_N else None,
                    pop_hi=side_st.get("pop_hi") if side_st.get("n", 0) >= MIN_N else None, pop_n=side_st.get("n", 0),
                    avg_r=side_st.get("avg_r"), hold_med=side_st.get("hold_med") or 6, hold_p25=side_st.get("hold_p25"),
                    hold_p75=side_st.get("hold_p75"), own=dict(n=own.get("n", 0), pop=own.get("pop"), avg_r=own.get("avg_r")))
        if signal:
            try:
                base["option"] = options_ideas.plan(base, src=_source(sym, u, df))
            except data.Throttled:
                raise
            except Exception as e:
                log.warning("mcx option plan %s: %s", sym, e)
                base["option"] = None
        out.append(base)
    out.sort(key=lambda x: (not x["signal"], -x["score"]))
    return dict(rows=out, variant=rp["variant"], variant_label=futures.VARIANTS[rp["variant"]], stats=st,
                signal_date=rp["last_day"].date().isoformat() if rp["last_day"] is not None else None,
                history_from=rp["history_from"].date().isoformat() if rp["history_from"] is not None else None,
                plan=dict(valid=futures.VALID, max_hold=futures.MAX_HOLD, t1_r=futures.T1_R, t2_r=futures.T2_R),
                rules=[RULE_LABEL[g] for g in SHOWN], min_n=MIN_N, asof=dt.datetime.now().timestamp())
