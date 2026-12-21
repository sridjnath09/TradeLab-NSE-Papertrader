"""Swing trade picks: stocks passing every one of a fixed set of classic swing rules on the daily chart, ranked, with a
plan (buy-stop entry, stop-loss, two targets, time exit) and the historical record of the same rules.

The rules (all must hold on the last completed daily bar; long only - a cash position can't be short overnight):
  trend     close > 50 EMA > 200 EMA, and the 50 EMA higher than 20 sessions ago     (trade with the trend)
  weekly    close above the 100-day EMA (about the 20-week average)                   (higher timeframe agrees)
  strength  3-month return beats Nifty 50's                                            (relative strength)
  pullback  a low in the last 5 sessions within 0.5 ATR of the 20 EMA (or below it), close still above the 50 EMA
                                                                                       (buy the dip, not the spike)
  reset     RSI(14) between 40 and 65                                                  (not overbought)
  bounce    close above the previous session's high                                    (buyers stepped back in)
  liquid    20-day average turnover >= Rs 10 cr and price >= Rs 50
  room      the 1-year high is >= 2R above the entry, or the stock is at a new high    (reward:risk >= 2)
  risk      the stop is 1-8% below the entry                                           (no tiny or huge stops)

Plan: buy-stop 0.1% above the signal day's high, valid 3 sessions (else expired); stop 0.2 ATR under the 5-session low
(R = entry - stop); book half at T1 = 1R and move the stop to the entry; exit the rest at T2 = 2R, at the stop, or at
the close of the 15th session in the trade. Results are net of a 0.25% round-trip delivery cost (brokerage, STT, fees).

Targets were chosen from six pre-declared variants (2R/3R, 1R/2R, 1.5R/3R with 25 sessions, a 2-ATR stop, near-high
leaders only, a Nifty-trend filter) on Oct 2024 - Oct 2025 only, then checked on Nov 2025 - Dec 2026. 1R/2R had the
highest win rate in both halves (45%), but every variant had a negative average result in both halves (about -0.12R
for this one): these rules have not made money on this universe in that period. The page shows that record.

Ranking: a 0-100 score (trend 25, strength 25, pullback 20, room 15, volume 10, market 5). Probability of profit and
holding time come from replaying the same rules on every stock over the stored daily history: the share of triggered
setups in the same score band that closed with a gain, and how long they were held. Gaps are honoured (a gap through
the stop exits at the open); when one daily bar touches both the stop and a target, the stop is assumed first. The
universe is today's stock list, so names that were delisted or dropped out are missing (survivorship bias): the real
figures were likely a little worse. Past behaviour of a rule does not promise the future.
"""
from __future__ import annotations

import concurrent.futures as cf
import datetime as dt
import logging
import math
import pickle
import threading
import time

import numpy as np
import pandas as pd

from scanner import data
from scanner.universe import CACHE, build

log = logging.getLogger("swing")
NIFTY = "NSE_INDEX|Nifty 50"
HIST_DAYS = 1100                    # ~3 years of daily candles for the replay
LONG = CACHE / "swing_hist.pkl"     # the older part of that history (synced to the cloud by cachesync)
RESULT = CACHE / "swing.pkl"        # last computed picks + stats, so a restart shows them at once
WARMUP = 210                        # sessions before the first testable signal (200 EMA)
VALID, MAX_HOLD = 3, 15             # buy-stop validity; sessions in a trade before the time exit
T1_R, T2_R = 1.0, 2.0
ROOM_R = 2.0                        # the 1-year high must be this far above the entry (or a new high)
COST = 0.0025                       # round-trip delivery cost as a fraction of the price
TOP = 5
BACKFILL_SESSIONS = 120             # how far back the track record is rebuilt the first time (~6 months)
MIN_TURNOVER, MIN_PRICE = 10.0, 50.0
RULES = [
    ("trend", "Uptrend: close > 50 EMA > 200 EMA, 50 EMA rising"),
    ("weekly", "Weekly trend up: above the 100-day EMA (≈ 20-week)"),
    ("strength", "Stronger than Nifty over 3 months"),
    ("pullback", "Pulled back to the 20 EMA, held above the 50 EMA"),
    ("reset", "RSI 40–65: reset, not overbought"),
    ("bounce", "Closed above the previous day's high"),
    ("liquid", "Liquid: ≥ ₹10 cr a day, price ≥ ₹50"),
    ("room", "Room to run: 1-year high ≥ 2R above entry (or a new high)"),
    ("risk", "Stop 1–8% below entry"),
]
STATUS = {"WAITING": "Waiting for entry", "EXPIRED": "Expired, never triggered", "OPEN": "In trade", "T2": "Target 2 hit",
          "T1_BE": "T1 booked, rest stopped at entry", "T1_TIME": "T1 booked, rest exited on time", "STOP": "Stop-loss hit",
          "TIME": "Time exit (15 sessions)"}


# ---------------- data ----------------
def _long_history(keys: list[str], progress=None) -> dict[str, pd.DataFrame]:
    """~3 years per stock: the old part comes from LONG (downloaded once, one call per stock), the recent part from
    the shared daily store, which is kept current every day."""
    try:
        old = pickle.loads(LONG.read_bytes()) if LONG.exists() else {}
    except Exception:
        old = {}
    need = [k for k in keys if k not in old]
    if need:
        done = 0
        with data.pool(6) as ex:
            futs = {ex.submit(data._hist_daily, k, HIST_DAYS): k for k in need}
            for fu in cf.as_completed(futs):
                k = futs[fu]
                try:
                    old[k] = fu.result()
                except data.Throttled:
                    pass                                     # fetched next time
                except Exception:
                    old[k] = pd.DataFrame(columns=["open", "high", "low", "close", "volume", "oi"])
                done += 1
                if progress and (done % 10 == 0 or done == len(need)):
                    progress(done, len(need), "Downloading 3 years of daily candles (once)")
        CACHE.mkdir(exist_ok=True)
        tmp = LONG.with_suffix(".tmp")
        tmp.write_bytes(pickle.dumps(old))
        tmp.replace(LONG)
        import cachesync
        cachesync.changed(LONG.name)
    recent = data.daily(keys)
    out = {}
    for k in keys:
        r, o = recent.get(k), old.get(k)
        if r is None or not len(r):
            continue
        out[k] = pd.concat([o[o.index < r.index[0]], r]) if o is not None and len(o) else r
    return out


def _with_today_if_closed(df: pd.DataFrame, q: dict | None, now: dt.datetime) -> pd.DataFrame:
    """Add today's bar only once the session is over (rules use completed bars)."""
    if now.weekday() < 5 and now.time() >= dt.time(15, 35):
        return data.with_today(df, q)
    return df


# ---------------- features and rules ----------------
def _ema(s: pd.Series, n: int) -> pd.Series:
    return s.ewm(span=n, adjust=False).mean()


def features(df: pd.DataFrame, nifty: pd.DataFrame) -> pd.DataFrame:
    """Every rule, the score and the plan for every bar (each uses only data up to that bar)."""
    d = df[["open", "high", "low", "close", "volume"]].astype(float).copy()
    c, h, l = d.close, d.high, d.low
    d["ema20"], d["ema50"], d["ema100"], d["ema200"] = _ema(c, 20), _ema(c, 50), _ema(c, 100), _ema(c, 200)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    d["atr"] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    dd = c.diff()
    up, dn = dd.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean(), (-dd.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    d["rsi"] = (100 - 100 / (1 + up / dn.replace(0, np.nan))).fillna(100)
    d["vol20"] = d.volume.rolling(20).mean().shift()
    d["turn20"] = (c * d.volume).rolling(20).mean() / 1e7
    d["slope50"] = d.ema50 / d.ema50.shift(20) - 1
    d["r63"] = c / c.shift(63) - 1
    n = nifty.close.astype(float).reindex(d.index).ffill()
    d["n63"] = n / n.shift(63) - 1
    d["mkt"] = n > _ema(n, 50)
    d["low5"] = l.rolling(5).min()
    d["hi250"] = h.rolling(250, min_periods=120).max()
    d["entry"] = (h * 1.001).round(2)
    d["stop"] = (d.low5 - 0.2 * d.atr).round(2)
    R = d.entry - d.stop
    d["risk_pct"] = 100 * R / d.entry
    d["t1"], d["t2"] = (d.entry + T1_R * R).round(2), (d.entry + T2_R * R).round(2)
    d["new_high"] = d.entry >= d.hi250
    d["room"] = (d.hi250 - d.entry) / R
    g = pd.DataFrame(index=d.index)
    g["trend"] = (c > d.ema50) & (d.ema50 > d.ema200) & (d.slope50 > 0)
    g["weekly"] = c > d.ema100
    g["strength"] = d.r63 > d.n63
    g["pullback"] = (d.low5 <= d.ema20 + 0.5 * d.atr) & (c > d.ema50)
    g["reset"] = d.rsi.between(40, 65)
    g["bounce"] = c > h.shift()
    g["liquid"] = (d.turn20 >= MIN_TURNOVER) & (c >= MIN_PRICE)
    g["room"] = d.new_high | (d.room >= ROOM_R)
    g["risk"] = d.risk_pct.between(1, 8)
    g.iloc[:WARMUP] = False
    d["ok"] = g.all(axis=1)
    for k in g:
        d["g_" + k] = g[k]
    # score (0-100): how good, among setups that pass every rule
    depth = (d.low5 - d.ema20) / d.atr
    pts = dict(
        trend=15 * (d.slope50 / 0.06).clip(0, 1) + 10 * ((c / d.ema200 - 1) / 0.2).clip(0, 1),
        strength=25 * ((d.r63 - d.n63) / 0.3).clip(0, 1),
        pullback=15 * (1 - ((depth + 0.1).abs() / 1.0)).clip(0, 1) + 5 * d.rsi.between(45, 60),
        room=15 * np.where(d.new_high, 1.0, ((d.room - ROOM_R) / 2).clip(0, 1)),
        volume=10 * ((d.volume / d.vol20 - 0.8) / 0.7).clip(0, 1),
        market=5 * d.mkt.astype(float),
    )
    for k, v in pts.items():
        d["s_" + k] = v
    d["score"] = sum(pts.values()).round(1)
    return d


# ---------------- what happened next ----------------
def simulate(o, h, l, c, entry: float, stop: float, t1: float, t2: float) -> dict:
    """Bars AFTER the signal day (numpy arrays). Returns the outcome in R (risk = entry - stop as planned), net of COST."""
    out = _simulate(o, h, l, c, entry, stop, t1, t2)
    if out["r"] is not None:
        out["r"] -= COST * out["fill"] / (entry - stop)
    return out


def _simulate(o, h, l, c, entry: float, stop: float, t1: float, t2: float, valid: int = VALID, max_hold: int = MAX_HOLD) -> dict:
    """Long-side mechanics; a short is simulated on negated prices (see scanner.futures)."""
    R = entry - stop
    n = len(o)
    f = next((i for i in range(min(valid, n)) if h[i] >= entry), None)
    if f is None:
        return dict(status="WAITING" if n < valid else "EXPIRED", fill_i=None, exit_i=None, fill=None, exit=None, r=None, half=False)
    fill = max(float(o[f]), entry)                            # a gap above the trigger fills at the open
    cur, half, booked = stop, False, 0.0
    last = min(n, f + max_hold) - 1
    for j in range(f, last + 1):
        if l[j] <= cur:                                       # the stop first when a bar touches both
            px = min(float(o[j]), cur) if j > f else cur      # a gap through the stop exits at the open
            r = booked + (0.5 if half else 1.0) * (px - fill) / R
            return dict(status="T1_BE" if half else "STOP", fill_i=f, exit_i=j, fill=fill, exit=px, r=r, half=half)
        if not half and h[j] >= t1:
            px = max(float(o[j]), t1) if j > f else t1
            booked, half, cur = 0.5 * (px - fill) / R, True, fill
        if half and h[j] >= t2:
            px = max(float(o[j]), t2) if j > f and o[j] > t2 else t2
            return dict(status="T2", fill_i=f, exit_i=j, fill=fill, exit=px, r=booked + 0.5 * (px - fill) / R, half=True)
    if last - f + 1 >= max_hold:                              # held the full max_hold sessions: out at that close
        px = float(c[last])
        return dict(status="T1_TIME" if half else "TIME", fill_i=f, exit_i=last, fill=fill, exit=px,
                    r=booked + (0.5 if half else 1.0) * (px - fill) / R, half=half)
    px = float(c[n - 1])
    return dict(status="OPEN", fill_i=f, exit_i=None, fill=fill, exit=None, r=booked + (0.5 if half else 1.0) * (px - fill) / R,
                half=half, last=px)


def _wilson(k: int, n: int, z: float = 1.645) -> tuple[float, float]:
    if not n:
        return (0.0, 1.0)
    p = k / n
    den = 1 + z * z / n
    mid, half = (p + z * z / (2 * n)) / den, z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return (max(0.0, mid - half), min(1.0, mid + half))


def _stats(trades: pd.DataFrame) -> dict:
    """Closed, triggered trades -> win rate (closed with a gain), average R, holding time."""
    t = trades[trades.status.isin(["T2", "T1_BE", "T1_TIME", "STOP", "TIME"])]
    n = len(t)
    if not n:
        return dict(n=0)
    wins = int((t.r > 0).sum())
    lo, hi = _wilson(wins, n)
    held = t.held.astype(float)
    return dict(n=n, wins=wins, pop=wins / n, pop_lo=lo, pop_hi=hi, avg_r=float(t.r.mean()), med_r=float(t.r.median()),
                hit_t1=float(t.half.mean()), hit_t2=float((t.status == "T2").mean()),
                hold_med=float(held.median()), hold_p25=float(held.quantile(0.25)), hold_p75=float(held.quantile(0.75)),
                hold_win_med=float(held[t.r > 0].median()) if wins else None,
                trigger_rate=n / max(1, len(trades[trades.status != "WAITING"])))


# ---------------- the full run ----------------
def run(progress=None) -> dict:
    progress = progress or (lambda a, b, msg="": None)
    now = dt.datetime.now()
    uni = build()
    uni = uni[uni.segment == "Stock"].reset_index(drop=True)
    keys = list(uni.key)
    hist = _long_history(keys + [NIFTY], progress)
    q = data.quotes(keys + [NIFTY])
    nifty = _with_today_if_closed(hist.get(NIFTY, pd.DataFrame()), q.get(NIFTY), now)
    if nifty.empty:
        raise RuntimeError("No Nifty history")
    rows, frames, lasts = [], {}, {}            # frames: key -> date index only; lasts: key -> last bar's features
    for i, u in enumerate(uni.itertuples()):
        df = hist.get(u.key)
        if df is None or len(df) < WARMUP + 20:
            continue
        df = _with_today_if_closed(df, q.get(u.key), now)
        d = features(df, nifty)
        frames[u.key], lasts[u.key] = d.index, d.iloc[-1]   # not the whole frame: 3 years x 515 stocks is ~150 MB
        o, h, l, c = (d[x].to_numpy() for x in ("open", "high", "low", "close"))
        for j in np.flatnonzero(d.ok.to_numpy()):
            r = d.iloc[j]
            sim = simulate(o[j + 1:], h[j + 1:], l[j + 1:], c[j + 1:], r.entry, r.stop, r.t1, r.t2)
            rows.append(dict(key=u.key, symbol=u.symbol, name=u.name, sector=u.sector, i=j, date=d.index[j], score=float(r.score),
                             entry=float(r.entry), stop=float(r.stop), t1=float(r.t1), t2=float(r.t2), risk_pct=float(r.risk_pct),
                             status=sim["status"], r=sim["r"], half=sim["half"],
                             fill_date=d.index[j + 1 + sim["fill_i"]] if sim["fill_i"] is not None else None,
                             exit_date=d.index[j + 1 + sim["exit_i"]] if sim["exit_i"] is not None else None,
                             fill=sim["fill"], exit=sim["exit"],
                             held=(sim["exit_i"] - sim["fill_i"] + 1) if sim["exit_i"] is not None else None))
        if i % 25 == 0:
            progress(i, len(uni), "Replaying the rules on every stock")
    setups = pd.DataFrame(rows)
    last_day = nifty.index[-1]
    # score bands from the replay (quartiles), each with its own record
    hist_setups = setups[setups.date < last_day] if len(setups) else setups
    edges = [float(x) for x in np.quantile(hist_setups.score, [0.25, 0.5, 0.75])] if len(hist_setups) >= 40 else [50.0, 60.0, 70.0]
    band = lambda s: int(np.searchsorted(edges, s, side="right"))
    if len(setups):
        setups["band"] = setups.score.map(band)
    bands = [dict(band=b, lo=([0.0] + edges)[b], hi=(edges + [100.0])[b], **_stats(hist_setups[hist_setups.score.map(band) == b]))
             for b in range(4)] if len(hist_setups) else []
    overall = _stats(hist_setups) if len(hist_setups) else dict(n=0)
    # market filter split: how the rules did with Nifty above / below its 50 EMA
    mk = {}
    if len(hist_setups):
        mkt = nifty.close.astype(float)
        mkt_ok = mkt > _ema(mkt, 50)
        flag = hist_setups.date.map(lambda x: bool(mkt_ok.get(x, False))).astype(bool)
        mk = dict(up=_stats(hist_setups[flag]), down=_stats(hist_setups[~flag]))
    # today's picks: setups on the last completed session, best score first, one per stock
    today = setups[setups.date == last_day].sort_values("score", ascending=False) if len(setups) else setups
    picks = []
    for _, s in today.iterrows():
        r = lasts[s.key]                                   # a setup dated last_day is the stock's last bar
        b = bands[int(s.band)] if bands else {}
        own = _stats(hist_setups[hist_setups.key == s.key]) if len(hist_setups) else dict(n=0)
        picks.append(dict(symbol=s.symbol, name=s.name, sector=s.sector, key=s.key, score=s.score, band=int(s.band),
                          signal_date=last_day.date().isoformat(), close=float(r.close), entry=s.entry, stop=s.stop, t1=s.t1,
                          t2=s.t2, risk_pct=s.risk_pct, atr=float(r.atr), rsi=float(r.rsi), new_high=bool(r.new_high),
                          room=None if r.new_high else float(r.room), vol_x=float(r.volume / r.vol20) if r.vol20 else None,
                          rs=float(r.r63 - r.n63), mkt=bool(r.mkt),
                          parts={k[2:]: float(r[k]) for k in r.index if k.startswith("s_")},
                          pop=b.get("pop"), pop_lo=b.get("pop_lo"), pop_hi=b.get("pop_hi"), pop_n=b.get("n", 0),
                          avg_r=b.get("avg_r"), hold_med=b.get("hold_med"), hold_p25=b.get("hold_p25"), hold_p75=b.get("hold_p75"),
                          hold_win_med=b.get("hold_win_med"), hit_t1=b.get("hit_t1"),
                          own=dict(n=own.get("n", 0), wins=own.get("wins", 0), avg_r=own.get("avg_r"))))
    # almost there: stocks missing exactly one rule on the last session (a watchlist, not picks)
    near = []
    labels = dict(RULES)
    for k, r in lasts.items():
        if r.name != last_day:
            continue
        miss = [g for g, _ in RULES if not r["g_" + g]]
        if len(miss) == 1 and miss[0] != "liquid":
            u = uni[uni.key == k].iloc[0]
            near.append(dict(symbol=u.symbol, name=u.name, sector=u.sector, key=k, score=float(r.score), close=float(r.close),
                             entry=float(r.entry), stop=float(r.stop), missing=labels[miss[0]], missing_key=miss[0]))
    near = sorted(near, key=lambda x: -x["score"])[:8]
    # the top-5 track record, rebuilt from the replay: each session's best 5 that weren't already waiting / in a trade
    track = _top_track(setups, frames, sessions=list(nifty.index[-BACKFILL_SESSIONS - 1:]))
    mo = nifty.close.astype(float)
    return dict(asof=time.time(), signal_date=last_day.date().isoformat(), complete=bool(now.time() >= dt.time(15, 35) or last_day.date() < now.date()),
                picks=picks, near=near, candidates=len(picks), universe=len(frames), edges=edges, bands=bands, overall=overall, market_split=mk,
                market=dict(up=bool(mo.iloc[-1] > _ema(mo, 50).iloc[-1]), nifty=float(mo.iloc[-1]), ema50=float(_ema(mo, 50).iloc[-1])),
                history_from=str(min(ix[WARMUP].date() for ix in frames.values() if len(ix) > WARMUP)), setups=len(hist_setups),
                track=track, rules=[dict(key=k, label=v) for k, v in RULES], plan=dict(valid=VALID, max_hold=MAX_HOLD, t1_r=T1_R, t2_r=T2_R))


def _num(x):
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else float(x)


def _top_track(setups: pd.DataFrame, frames: dict, sessions: list) -> list[dict]:
    """For each session: the 5 best-scoring setups whose stock had no earlier pick still waiting or in a trade."""
    if not len(setups):
        return []
    busy: dict[str, pd.Timestamp] = {}                      # stock -> session after which it is free again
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
            idx = frames[s.key]
            end = s.exit_date if pd.notna(s.exit_date) else (idx[min(len(idx) - 1, int(s.i) + VALID)] if pd.isna(s.fill_date) else idx[-1])
            busy[s.key] = end
            out.append(dict(signal_date=day.date().isoformat(), rank=rank, symbol=s.symbol, name=s.name, key=s.key, score=s.score,
                            entry=s.entry, stop=s.stop, t1=s.t1, t2=s.t2, risk_pct=s.risk_pct, status=s.status,
                            fill_date=s.fill_date.date().isoformat() if pd.notna(s.fill_date) else None, fill=_num(s.fill),
                            exit_date=s.exit_date.date().isoformat() if pd.notna(s.exit_date) else None, exit=_num(s.exit),
                            r=None if s.r is None or (isinstance(s.r, float) and math.isnan(s.r)) else float(s.r),
                            held=None if s.held is None or (isinstance(s.held, float) and math.isnan(s.held)) else int(s.held), half=bool(s.half)))
            if rank == TOP:
                break
    return out


# ---------------- background job ----------------
_state = dict(result=None, busy=False, progress=(0, 0, ""), error=None, force=False, seen=0.0)
_thread = None


def _load():
    if _state["result"] is None and RESULT.exists():
        try:
            _state["result"] = pickle.loads(RESULT.read_bytes())
        except Exception as e:
            log.warning("swing load: %s", e)


def _due(now: dt.datetime) -> bool:
    res = _state["result"]
    if res is None or _state["force"]:
        return True
    asof = dt.datetime.fromtimestamp(res["asof"])
    close = dt.datetime.combine(now.date(), dt.time(15, 35))
    if now.weekday() < 5 and now >= close > asof:              # once after each session's close
        return True
    return (now - asof).total_seconds() > 6 * 3600 and now.weekday() < 5   # and a catch-up during long sessions


def _run():
    _state.update(busy=True, force=False, error=None)
    try:
        with data.HEAVY, data.background():                  # one big scan at a time (memory); pages first
            res = run(lambda a, b, msg="": _state.update(progress=(a, b, msg)))
        _state["result"] = res
        CACHE.mkdir(exist_ok=True)
        tmp = RESULT.with_suffix(".tmp")
        tmp.write_bytes(pickle.dumps(res))
        tmp.replace(RESULT)
        import cachesync
        cachesync.changed(RESULT.name)
        try:
            from api import swing_track
            swing_track.sync(res)
        except Exception as e:
            log.warning("swing track: %s", e)
    except Exception as e:
        log.warning("swing run: %s", e)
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
    _load()
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_loop, name="swing", daemon=True)
        _thread.start()


def state(force: bool = False) -> dict:
    _load()
    if force and not _state["busy"]:
        _state["force"] = True
    start()
    return _state
