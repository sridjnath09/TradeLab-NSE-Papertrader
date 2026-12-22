"""Stock futures picks: long AND short trend trades on F&O stocks, with a plan (stop-order entry, stop, two targets, time
exit), odds from replaying the same rules on ~3 years of daily bars, and the rebuilt track record.

Stocks use weekly 6-month momentum (stock_features, STOCK_RULES), the winner of a Dec 2026 10-year test of 14
strategies: each week's first session ranks F&O stocks by their 6-month return skipping the last month; the top 10% above
their 50 DMA are longs (Nifty above its 200 DMA), the bottom 10% below it are shorts (Nifty below its 50 DMA). Stop-order
entry 0.1% past the signal day's high (low), valid 2 sessions; 1.5 ATR stop; half at 1R, stop to entry, rest at 2R or
session 10. Futures OI is shown and nudges the order (api/futures_live.py) but is not in the replay.

features() below holds the older rules, still used for MCX (commodity=True; api/mcx_options.py). Its notes:

Common filter (mirrored for shorts):
  trend     close > 50 EMA, 20 EMA > 50 EMA > 200 EMA, 50 EMA rising over 10 sessions      (shorts: all reversed)
  adx       ADX(14) >= 20 with +DI above -DI                                                (a trend, not chop)
  strength  3-month return beats Nifty 50's (shorts: lags it)
  liquid    20-day average turnover >= Rs 10 cr
  risk      stop 1-6% from the entry
Three entry variants were DECLARED BEFORE looking at any result; the replay's first half picks one, the second half
checks it (and all three are shown, so nothing is hidden):
  breakout  close beyond the previous 20-session high (low) on >= 1.2x average volume
  pullback  a low (high) within 0.5 ATR of the 20 EMA in the last 3 sessions, close beyond the previous session's
            high (low), RSI 40-65 (35-60)
  bo_mkt    breakout, and Nifty on the same side of its 50 EMA
Plan: stop order 0.1% beyond the signal day's high (low), valid 2 sessions; stop 1.5 ATR from the entry (R); book half
at 1R and move the stop to the entry; the rest at 2R, the stop, or the close of the 10th session. 0.1% round-trip cost.

Replayed on the cash (spot) price: futures track it plus a small premium that shrinks into expiry, so the levels are
shifted by today's premium for the contract shown. Rolling over and expiry are not simulated (10 sessions fit inside
one month when the next contract is used near expiry). The stock list is today's F&O list: names dropped from F&O are
missing (survivorship bias). Futures OI is shown with each pick (5-session and today's build-up) and nudges the order
(+/-10 points) but is NOT in the replay: only ~60 days of futures OI history are stored, too little to test.
"""
from __future__ import annotations

import datetime as dt
import logging
import pickle
import time

import numpy as np
import pandas as pd

from scanner import data, swing
from scanner.universe import CACHE, build

log = logging.getLogger("futures")
NIFTY = swing.NIFTY
RESULT = CACHE / "futures.pkl"
WARMUP = 210
VALID, MAX_HOLD = 2, 10
STOP_ATR, T1_R, T2_R = 1.5, 1.0, 2.0
COST = 0.001                      # round trip: brokerage, STT on the sell side, fees, a little slippage
MIN_TURNOVER = 10.0
TOP = 5
BACKFILL = 120                    # sessions of rebuilt track record
VARIANTS = {"breakout": "20-session breakout on volume", "pullback": "Pullback to the 20 EMA, then a bounce",
            "bo_mkt": "Breakout, with Nifty's trend"}
RULES = [("trend", "Trend: 20 EMA beyond 50 EMA beyond 200 EMA, 50 EMA sloping the trade's way, close beyond the 50 EMA"),
         ("adx", "ADX 20+ with the directional index on the trade's side"),
         ("strength", "3-month return ahead of Nifty (shorts: behind it)"),
         ("liquid", "Turnover ≥ ₹10 cr a day"),
         ("risk", "Stop 1–6% from the entry (1.5 ATR)")]
STATUS = swing.STATUS | {"TIME": f"Time exit ({MAX_HOLD} sessions)"}


def _ema(s, n):
    return s.ewm(span=n, adjust=False).mean()


def features(df: pd.DataFrame, nifty: pd.DataFrame, commodity: bool = False) -> dict[int, pd.DataFrame]:
    """side (+1 long, -1 short) -> per-bar rules, variants, plan and score (each bar uses only data up to it).
    commodity=True (MCX): the stock-only rules (strength vs Nifty, ₹ turnover) and Nifty's score parts are left out."""
    b = df[["open", "high", "low", "close", "volume"]].astype(float)
    o, h, l, c, v = b.open, b.high, b.low, b.close, b.volume
    e20, e50, e200 = _ema(c, 20), _ema(c, 50), _ema(c, 200)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / 14, adjust=False).mean()
    up, dn = h.diff(), -l.diff()
    pdm = pd.Series(np.where((up > dn) & (up > 0), up, 0.0), index=b.index)
    mdm = pd.Series(np.where((dn > up) & (dn > 0), dn, 0.0), index=b.index)
    pdi = 100 * pdm.ewm(alpha=1 / 14, adjust=False).mean() / atr
    mdi = 100 * mdm.ewm(alpha=1 / 14, adjust=False).mean() / atr
    adx = (100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)).ewm(alpha=1 / 14, adjust=False).mean()
    dd = c.diff()
    gu, gd = dd.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean(), (-dd.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi = (100 - 100 / (1 + gu / gd.replace(0, np.nan))).fillna(100)
    vol20 = v.rolling(20).mean().shift()
    turn20 = (c * v).rolling(20).mean() / 1e7
    slope = e50 / e50.shift(10) - 1
    n = nifty.close.astype(float).reindex(b.index).ffill()
    rel = (c / c.shift(63) - 1) - (n / n.shift(63) - 1)
    mkt = (n > _ema(n, 50)).astype(int) * 2 - 1                       # +1 Nifty above its 50 EMA, -1 below
    volx = v / vol20
    out = {}
    for s in (1, -1):
        d = pd.DataFrame(index=b.index)
        d["close"], d["atr"], d["rsi"], d["adx"], d["volx"], d["rel"] = c, atr, rsi, adx, volx, rel
        d["entry"] = ((h * 1.001) if s > 0 else (l * 0.999)).round(2)
        d["stop"] = (d.entry - s * STOP_ATR * atr).round(2)
        R = s * (d.entry - d.stop)
        d["risk_pct"] = 100 * R / d.entry
        d["t1"], d["t2"] = (d.entry + s * T1_R * R).round(2), (d.entry + s * T2_R * R).round(2)
        g = pd.DataFrame(index=b.index)
        g["trend"] = (s * (c - e50) > 0) & (s * (e20 - e50) > 0) & (s * (e50 - e200) > 0) & (s * slope > 0)
        g["adx"] = (adx >= 20) & (s * (pdi - mdi) > 0)
        g["strength"] = (s * rel > 0) if not commodity else pd.Series(True, index=b.index)
        g["liquid"] = (turn20 >= MIN_TURNOVER) if not commodity else pd.Series(True, index=b.index)
        g["risk"] = d.risk_pct.between(1, 6 if not commodity else 10)   # commodities swing wider (natgas ~4% a day)
        g.iloc[:WARMUP] = False
        base = g.all(axis=1)
        brk = (s * (c - (h.rolling(20).max().shift() if s > 0 else l.rolling(20).min().shift())) > 0) & (volx >= 1.2)
        touch = (l.rolling(3).min() <= e20 + 0.5 * atr) if s > 0 else (h.rolling(3).max() >= e20 - 0.5 * atr)
        pull = touch & (s * (c - (h.shift() if s > 0 else l.shift())) > 0) & (rsi.between(40, 65) if s > 0 else rsi.between(35, 60))
        d["v_breakout"] = base & brk
        d["v_pullback"] = base & pull
        d["v_bo_mkt"] = base & brk & ((mkt == s) if not commodity else True)
        for k in g:
            d["g_" + k] = g[k]
        d["mkt"] = mkt == s
        pts = dict(trend=25 * ((adx - 20) / 20).clip(0, 1), strength=25 * (s * rel / 0.3).clip(0, 1) * (not commodity),
                   volume=15 * ((volx - 0.8) / 1.2).clip(0, 1),
                   stretch=15 * (1 - (c - e20).abs() / (3 * atr)).clip(0, 1),            # less extended is better
                   momentum=10 * (((rsi - 50) / 20) if s > 0 else ((50 - rsi) / 20)).clip(0, 1),
                   market=10 * (mkt == s).astype(float) * (not commodity))
        for k, x in pts.items():
            d["s_" + k] = x
        d["score"] = sum(pts.values()).round(1)
        out[s] = d
    return out


# ---------------- stock rules: weekly 6-month momentum (winner of the Dec 2026 10-year strategy test) ----------------
# 14 strategies x market gate x 3 exits + stop-order entries were run on 10 years of 219 F&O stocks (scratchpad bt4.py).
# This one ranked first: +0.087R a trade (90% interval +0.04..+0.13), 54% wins, 7 of 9 years in profit, longs and shorts
# both positive, and it held up on 2017-2024, years not used when it was proposed. Caveats: today's F&O list
# (survivorship flatters longs), many strategies tested.
STOCK_VARIANTS = {"momentum": "6-month momentum, top/bottom 10%, with the market's trend",
                  "mom_nogate": "6-month momentum, top/bottom 10%, ignoring the market"}
STOCK_CHOSEN = "momentum"                                     # fixed by the 10-year test; the other is shown for comparison
STOCK_RULES = [("momentum", "Weekly rank: 6-month return (skipping the last month) in the top 10% of F&O stocks (shorts: bottom 10%)"),
               ("trend", "Close above the 50 DMA (shorts: below)"),
               ("regime", "Market: longs only with Nifty above its 200 DMA, shorts only with Nifty below its 50 DMA"),
               ("liquid", "Turnover ≥ ₹10 cr a day"),
               ("risk", "Stop 1–6% away (1.5 ATR from the entry)")]
MOM_LOOK, MOM_SKIP, MOM_TOP = 147, 21, 0.10


def momentum_rank(closes: dict[str, pd.Series]) -> pd.DataFrame:
    """Percentile of the 6-1 month return across all F&O stocks, on the first session of each week only (NaN otherwise)."""
    mom = pd.DataFrame({k: c.shift(MOM_SKIP) / c.shift(MOM_LOOK) - 1 for k, c in closes.items()})
    iso = mom.index.isocalendar()
    wk = iso.year.astype(int) * 100 + iso.week.astype(int)
    first = wk.ne(wk.shift()).to_numpy()
    return mom.rank(axis=1, pct=True).where(pd.Series(first, index=mom.index), np.nan, axis=0)


def stock_features(df: pd.DataFrame, nifty: pd.DataFrame, mrank: pd.Series) -> dict[int, pd.DataFrame]:
    """side -> per-bar momentum rules, variants, plan and score (each bar uses only data up to it). Same columns as features().
    mrank: this stock's weekly momentum percentile (momentum_rank), aligned to df."""
    b = df[["open", "high", "low", "close", "volume"]].astype(float)
    h, l, c, v = b.high, b.low, b.close, b.volume
    s50 = c.rolling(50).mean()
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / 14, adjust=False).mean()
    up, dn = h.diff(), -l.diff()
    pdm = pd.Series(np.where((up > dn) & (up > 0), up, 0.0), index=b.index)
    mdm = pd.Series(np.where((dn > up) & (dn > 0), dn, 0.0), index=b.index)
    pdi = 100 * pdm.ewm(alpha=1 / 14, adjust=False).mean() / atr
    mdi = 100 * mdm.ewm(alpha=1 / 14, adjust=False).mean() / atr
    adx = (100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)).ewm(alpha=1 / 14, adjust=False).mean()
    dd = c.diff()
    gu, gd = dd.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean(), (-dd.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi = (100 - 100 / (1 + gu / gd.replace(0, np.nan))).fillna(100)
    volx = v / v.rolling(20).mean().shift()
    turn20 = (c * v).rolling(20).mean() / 1e7
    n = nifty.close.astype(float).reindex(b.index).ffill()
    rel = (c / c.shift(63) - 1) - (n / n.shift(63) - 1)
    n_up, n_dn = (n > n.rolling(200).mean()), (n < n.rolling(50).mean())
    mr = mrank.reindex(b.index)
    out = {}
    for s in (1, -1):
        d = pd.DataFrame(index=b.index)
        d["close"], d["atr"], d["rsi"], d["adx"], d["volx"], d["rel"] = c, atr, rsi, adx, volx, rel
        d["entry"] = ((h * 1.001) if s > 0 else (l * 0.999)).round(2)
        d["stop"] = (d.entry - s * STOP_ATR * atr).round(2)
        R = s * (d.entry - d.stop)
        d["risk_pct"] = 100 * R / d.entry
        d["t1"], d["t2"] = (d.entry + s * T1_R * R).round(2), (d.entry + s * T2_R * R).round(2)
        g = pd.DataFrame(index=b.index)
        g["momentum"] = ((mr >= 1 - MOM_TOP) if s > 0 else (mr <= MOM_TOP)).fillna(False).astype(bool)
        g["trend"] = s * (c - s50) > 0
        g["regime"] = (n_up if s > 0 else n_dn).fillna(False).astype(bool)
        g["liquid"] = turn20 >= MIN_TURNOVER
        g["risk"] = d.risk_pct.between(1, 6)
        g.iloc[:WARMUP] = False
        d["v_mom_nogate"] = g.drop(columns="regime").all(axis=1)
        d["v_momentum"] = d.v_mom_nogate & g.regime
        for k in g:
            d["g_" + k] = g[k]
        d["mkt"] = g.regime
        ext = ((mr - (1 - MOM_TOP)) / MOM_TOP) if s > 0 else ((MOM_TOP - mr) / MOM_TOP)
        pts = dict(momentum=70 * ext.clip(0, 1).fillna(0), trend=30 * ((adx - 15) / 25).clip(0, 1).fillna(0))
        for k, x in pts.items():
            d["s_" + k] = x
        d["score"] = sum(pts.values()).round(1)
        out[s] = d
    return out


def simulate(o, h, l, c, side: int, entry: float, stop: float, t1: float, t2: float) -> dict:
    """Bars after the signal day. A short runs the long mechanics on negated prices; r is in R, net of COST."""
    if side > 0:
        out = swing._simulate(o, h, l, c, entry, stop, t1, t2, valid=VALID, max_hold=MAX_HOLD)
    else:
        out = swing._simulate(-o, -l, -h, -c, -entry, -stop, -t1, -t2, valid=VALID, max_hold=MAX_HOLD)
        for k in ("fill", "exit", "last"):
            if out.get(k) is not None:
                out[k] = -out[k]
    if out["r"] is not None:
        out["r"] -= COST * abs(out["fill"]) / abs(entry - stop)
    return out


def _with_today_if_closed(df, q, now):
    return swing._with_today_if_closed(df, q, now)


def run(progress=None) -> dict:
    progress = progress or (lambda a, b, msg="": None)
    now = dt.datetime.now()
    uni = build()
    uni = uni[(uni.segment == "Stock") & uni.fno].reset_index(drop=True)
    keys = list(uni.key)
    hist = swing._long_history(keys + [NIFTY], progress)
    q = data.quotes(keys + [NIFTY])
    nifty = _with_today_if_closed(hist.get(NIFTY, pd.DataFrame()), q.get(NIFTY), now)
    if nifty.empty:
        raise RuntimeError("No Nifty history")
    frames = {}
    for u in uni.itertuples():                                       # momentum is a cross-sectional rank: all closes first
        df = hist.pop(u.key, None)
        if df is not None and len(df) >= WARMUP + 20:
            frames[u.key] = _with_today_if_closed(df, q.get(u.key), now)
    del hist
    mrank = momentum_rank({k: df.close.astype(float) for k, df in frames.items()})
    weekly = mrank.index[mrank.notna().any(axis=1).to_numpy()]
    last_sig = weekly[weekly <= nifty.index[-1]].max() if len(weekly) else nifty.index[-1]   # this week's signal session
    rows, idx, lasts = [], {}, {}
    for i, u in enumerate(uni.itertuples()):
        df = frames.pop(u.key, None)                                 # freed as we go
        if df is None:
            continue
        o, h, l, c = (df[x].to_numpy(float) for x in ("open", "high", "low", "close"))
        idx[u.key] = df.index
        for s, d in stock_features(df, nifty, mrank[u.key]).items():
            lasts[(u.key, s)] = d.loc[last_sig] if last_sig in d.index else d.iloc[-1]
            sig = d.v_mom_nogate.to_numpy()                          # every variant is a subset of this
            for j in np.flatnonzero(sig):
                r = d.iloc[j]
                sim = simulate(o[j + 1:], h[j + 1:], l[j + 1:], c[j + 1:], s, r.entry, r.stop, r.t1, r.t2)
                rows.append(dict(key=u.key, symbol=u.symbol, name=u.name, sector=u.sector, side=s, i=j, date=d.index[j],
                                 score=float(r.score), entry=float(r.entry), stop=float(r.stop), t1=float(r.t1), t2=float(r.t2),
                                 risk_pct=float(r.risk_pct), **{k: bool(r["v_" + k]) for k in STOCK_VARIANTS}, status=sim["status"], r=sim["r"], half=sim["half"],
                                 fill_date=df.index[j + 1 + sim["fill_i"]] if sim["fill_i"] is not None else None,
                                 exit_date=df.index[j + 1 + sim["exit_i"]] if sim["exit_i"] is not None else None,
                                 fill=sim["fill"], exit=sim["exit"],
                                 held=(sim["exit_i"] - sim["fill_i"] + 1) if sim["exit_i"] is not None else None))
        if i % 20 == 0:
            progress(i, len(uni), "Replaying the futures rules on every F&O stock")
    setups = pd.DataFrame(rows)
    last_day = nifty.index[-1]
    past = setups[setups.date < last_day] if len(setups) else setups
    start = min((ix[WARMUP] for ix in idx.values() if len(ix) > WARMUP), default=last_day)
    split = start + (last_day - start) / 2                           # first half picks the variant, second half checks it
    variants = []
    for v, label in STOCK_VARIANTS.items():
        t = past[past[v]] if len(past) else past
        variants.append(dict(key=v, label=label, all=swing._stats(t), train=swing._stats(t[t.date < split]),
                             test=swing._stats(t[t.date >= split]),
                             long=swing._stats(t[t.side == 1]), short=swing._stats(t[t.side == -1])))
    chosen = STOCK_CHOSEN
    mine = setups[setups[chosen]] if len(setups) else setups
    hist_m = mine[mine.date < last_day] if len(mine) else mine
    edges = [float(x) for x in np.quantile(hist_m.score, [0.25, 0.5, 0.75])] if len(hist_m) >= 40 else [40.0, 55.0, 70.0]
    band = lambda sc: int(np.searchsorted(edges, sc, side="right"))
    bands = [dict(band=b, lo=([0.0] + edges)[b], hi=(edges + [100.0])[b], **swing._stats(hist_m[hist_m.score.map(band) == b]))
             for b in range(4)] if len(hist_m) else []
    picks = []
    # Signals come once a week; a pick stays on screen while its stop-order entry is still waiting (valid VALID sessions).
    today = mine[(mine.date == last_sig) & (mine.status == "WAITING")].sort_values("score", ascending=False) if len(mine) else mine
    for _, s in today.iterrows():
        r = lasts[(s.key, int(s.side))]
        b = bands[band(s.score)] if bands else {}
        own = swing._stats(hist_m[(hist_m.key == s.key) & (hist_m.side == s.side)]) if len(hist_m) else dict(n=0)
        picks.append(dict(symbol=s.symbol, name=s.name, sector=s.sector, key=s.key, side=int(s.side), score=s.score, band=band(s.score),
                          signal_date=last_sig.date().isoformat(), close=float(r.close), entry=s.entry, stop=s.stop, t1=s.t1, t2=s.t2,
                          risk_pct=s.risk_pct, atr=float(r.atr), rsi=float(r.rsi), adx=float(r.adx), vol_x=_num(r.volx),
                          rs=float(r.rel), mkt=bool(r.mkt), parts={k[2:]: float(r[k]) for k in r.index if k.startswith("s_")},
                          pop=b.get("pop"), pop_lo=b.get("pop_lo"), pop_hi=b.get("pop_hi"), pop_n=b.get("n", 0), avg_r=b.get("avg_r"),
                          hold_med=b.get("hold_med"), hold_p25=b.get("hold_p25"), hold_p75=b.get("hold_p75"),
                          hold_win_med=b.get("hold_win_med"), hit_t1=b.get("hit_t1"),
                          own=dict(n=own.get("n", 0), wins=own.get("wins", 0), avg_r=own.get("avg_r"))))
    track = _track(mine, idx, list(nifty.index[-BACKFILL - 1:]))
    mo = nifty.close.astype(float)
    return dict(asof=time.time(), signal_date=last_sig.date().isoformat(), last_session=last_day.date().isoformat(), weekly=True,
                complete=bool(now.time() >= dt.time(15, 35) or last_day.date() < now.date()),
                picks=picks, universe=len(idx), chosen=chosen, variants=variants, split=split.date().isoformat(),
                history_from=start.date().isoformat(), edges=edges, bands=bands,
                overall=next(x["all"] for x in variants if x["key"] == chosen),
                market=dict(up=bool(mo.iloc[-1] > _ema(mo, 50).iloc[-1]), nifty=float(mo.iloc[-1]),
                            longs=bool(mo.iloc[-1] > mo.rolling(200).mean().iloc[-1]), shorts=bool(mo.iloc[-1] < mo.rolling(50).mean().iloc[-1])),
                chosen_fixed=True, track=track, rules=[dict(key=k, label=v) for k, v in STOCK_RULES],
                plan=dict(valid=VALID, max_hold=MAX_HOLD, t1_r=T1_R, t2_r=T2_R, stop_atr=STOP_ATR, cost=COST,
                          stop_text=f"{STOP_ATR} ATR from the entry"))


def _num(x):
    return None if x is None or not np.isfinite(float(x)) else float(x)


def _track(setups: pd.DataFrame, idx: dict, sessions: list) -> list[dict]:
    """Each session's 5 best-scoring setups (either side) whose stock had no earlier pick still waiting or in a trade."""
    if not len(setups):
        return []
    busy: dict[str, pd.Timestamp] = {}
    out = []
    by_day = {d: g.sort_values("score", ascending=False) for d, g in setups[setups.date.isin(sessions)].groupby("date")}
    for day in sessions:
        g = by_day.get(day)
        if g is None:
            continue
        rank = 0
        for _, s in g.iterrows():
            if s.key in busy and day <= busy[s.key]:
                continue
            rank += 1
            ix = idx[s.key]
            busy[s.key] = s.exit_date if pd.notna(s.exit_date) else (ix[min(len(ix) - 1, int(s.i) + VALID)] if pd.isna(s.fill_date) else ix[-1])
            out.append(dict(signal_date=day.date().isoformat(), rank=rank, symbol=s.symbol, key=s.key, side=int(s.side), score=s.score,
                            entry=s.entry, stop=s.stop, t1=s.t1, t2=s.t2, risk_pct=s.risk_pct, status=s.status,
                            status_text=STATUS.get(s.status, s.status),
                            fill_date=s.fill_date.date().isoformat() if pd.notna(s.fill_date) else None, fill=_num(s.fill),
                            exit_date=s.exit_date.date().isoformat() if pd.notna(s.exit_date) else None, exit=_num(s.exit),
                            r=_num(s.r), held=None if pd.isna(s.held) else int(s.held), half=bool(s.half)))
            if rank == TOP:
                break
    return sorted(out, key=lambda t: (t["signal_date"], -t["rank"]), reverse=True)   # newest day first, #1 on top


# ---------------- background job (runs after swing, never alongside it: data.HEAVY) ----------------
_state = dict(result=None, busy=False, progress=(0, 0, ""), error=None, force=False)
_thread = None


def _load():
    if _state["result"] is None and RESULT.exists():
        try:
            _state["result"] = pickle.loads(RESULT.read_bytes())
            if _state["result"].get("chosen") != STOCK_CHOSEN:    # saved under older stock rules: recompute
                _state["force"] = True
        except Exception as e:
            log.warning("futures load: %s", e)


def _due(now: dt.datetime) -> bool:
    res = _state["result"]
    if res is None or _state["force"]:
        return True
    asof = dt.datetime.fromtimestamp(res["asof"])
    close = dt.datetime.combine(now.date(), dt.time(15, 35))
    if now.weekday() < 5 and now >= close > asof:
        return True
    return (now - asof).total_seconds() > 6 * 3600 and now.weekday() < 5


def _run():
    _state.update(busy=True, force=False, error=None)
    try:
        with data.HEAVY, data.background():
            res = run(lambda a, b, msg="": _state.update(progress=(a, b, msg)))
        _state["result"] = res
        CACHE.mkdir(exist_ok=True)
        tmp = RESULT.with_suffix(".tmp")
        tmp.write_bytes(pickle.dumps(res))
        tmp.replace(RESULT)
        import cachesync
        cachesync.changed(RESULT.name)
    except Exception as e:
        log.warning("futures run: %s", e)
        _state["error"] = f"{type(e).__name__}: {e}"
    finally:
        _state["busy"] = False
        data.release_memory()                            # give the scan's memory back before the next job


def _loop():
    while True:
        if _due(dt.datetime.now()) and not data.sync_pending() and (_state["result"] is None or _state["force"] or data.LIMIT.budget_ok(0.7)):
            _run()
        time.sleep(30)


def start():
    global _thread
    import threading
    _load()
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_loop, name="futures", daemon=True)
        _thread.start()


def state(force: bool = False) -> dict:
    _load()
    if force and not _state["busy"]:
        _state["force"] = True
    start()
    return _state
