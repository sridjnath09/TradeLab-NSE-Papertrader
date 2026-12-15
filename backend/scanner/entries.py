"""Fresh entries: stocks whose full indicator checklist has just started holding on a timeframe.

A BUY needs every one of these on a completed bar (SELL is the mirror image):
  trend      close > 20 EMA > 50 EMA
  supertrend Supertrend (10, 3) up
  macd       MACD above its signal line
  rsi        RSI(14) > 55   (momentum; above 75 is flagged "stretched", not excluded)
  adx        ADX(14) >= 20 with +DI > -DI
and, on the bar where they all first held (the entry bar), volume >= 1.2x the previous 20 bars' average.

"Fresh" = the checklist became true within the last few completed bars after at least one bar where it wasn't.
Only completed bars count; a bar still forming that meets everything is reported separately as "forming" (it can
still change before it closes). Intraday (15m/30m/1h) scans F&O stocks from 5-minute candles; swing (1D/1W) scans
every stock with >= Rs 10 cr average daily turnover. Rules are fixed in advance; they describe the chart, they do
not predict it.
"""
from __future__ import annotations

import datetime as dt
import logging
import pickle
import threading
import time

import numpy as np
import pandas as pd

import market
from scanner import data, intraday_ideas, ta
from scanner.universe import CACHE, build

log = logging.getLogger("entries")

RULES = [   # key, label (bull / bear), bull test, bear test - on the indicator frame
    ("trend", ("Price > 20 EMA > 50 EMA", "Price < 20 EMA < 50 EMA"),
     lambda d: (d.close > d.ema20) & (d.ema20 > d.ema50), lambda d: (d.close < d.ema20) & (d.ema20 < d.ema50)),
    ("st", ("Supertrend up", "Supertrend down"), lambda d: d.st_dir == 1, lambda d: d.st_dir == -1),
    ("macd", ("MACD above signal", "MACD below signal"), lambda d: d.macdh > 0, lambda d: d.macdh < 0),
    ("rsi", ("RSI > 55", "RSI < 45"), lambda d: d.rsi > 55, lambda d: d.rsi < 45),
    ("adx", ("ADX ≥ 20, +DI > −DI", "ADX ≥ 20, −DI > +DI"),
     lambda d: (d.adx >= 20) & (d.pdi > d.ndi), lambda d: (d.adx >= 20) & (d.ndi > d.pdi)),
]
VOL_X = 1.2              # entry-bar volume vs the previous 20 bars
MAX_AGE = 5              # bars since entry kept in the result (the page filters further)
REENTRY_GAP = 10         # a previous run that ended this many bars before counts as a re-entry (trend resumed)
MIN_TURNOVER = 10.0      # Rs cr / day, swing universe
TF_MIN = {"15m": 15, "30m": 30, "1h": 60}
GROUPS = {"intraday": ("15m", "30m", "1h"), "swing": ("1D", "1W")}
NSE_CLOSE = dt.time(15, 30)
IDLE = 15 * 60           # stop refreshing a group nobody has looked at for this long
AUTO = (dt.time(9, 0), dt.time(15, 45))   # weekdays: keep both scans fresh whether or not anyone is looking
FILE = CACHE / "entries.pkl"             # last results, so a restart/deploy shows them at once (synced by cachesync)


# ---------------- pure signal logic ----------------
def evaluate(d: pd.DataFrame, n_done: int) -> list[dict]:
    """d: ta.indicators frame (oldest -> newest); the first n_done bars are complete. Returns fresh / forming entries."""
    if n_done < 60:
        return []
    vol_x = d.volume / d.volume.rolling(20).mean().shift()
    out = []
    for side in (1, -1):
        checks = pd.DataFrame({k: (bull(d) if side > 0 else bear(d)) for k, _, bull, bear in RULES})
        ok = checks.all(axis=1).to_numpy()
        done = ok[:n_done]
        last = n_done - 1
        if done[last]:
            off = np.flatnonzero(~done)
            if not len(off):
                continue                                         # held for the whole history: nothing fresh
            start = int(off[-1]) + 1
            age = last - start
            if age > MAX_AGE or pd.isna(d.ema50.iloc[start - 1]):
                continue
            before = np.flatnonzero(done[:start - 1])
            out.append(dict(side=side, state="fresh", start=start, age=age,
                            trigger=[lab[0 if side > 0 else 1] for k, lab, *_ in RULES if not checks[k].iloc[start - 1]],
                            reentry=bool(len(before) and start - 1 - before[-1] <= REENTRY_GAP),
                            vol_x=float(vol_x.iloc[start]) if pd.notna(vol_x.iloc[start]) else None))
        elif n_done < len(d) and ok[-1]:
            out.append(dict(side=side, state="forming", start=len(d) - 1, age=None,
                            trigger=[lab[0 if side > 0 else 1] for k, lab, *_ in RULES if not checks[k].iloc[last]],
                            reentry=False, vol_x=float(vol_x.iloc[-1]) if pd.notna(vol_x.iloc[-1]) else None))
    return out


def _trend(d: pd.DataFrame | None) -> int:
    """Higher-timeframe direction: +1 when price is above the 20 EMA with Supertrend up, -1 the mirror, else 0."""
    if d is None or len(d) < 30:
        return 0
    r = d.iloc[-1]
    return 1 if r.close > r.ema20 and r.st_dir == 1 else -1 if r.close < r.ema20 and r.st_dir == -1 else 0


def _intraday_done(bars: pd.DataFrame, minutes: int, now: dt.datetime) -> int:
    """How many bars are complete: a bar ends at start + timeframe, or at the 15:30 close if that comes first."""
    n = len(bars)
    while n:
        s = bars.index[n - 1].to_pydatetime()
        end = min(s + dt.timedelta(minutes=minutes), dt.datetime.combine(s.date(), NSE_CLOSE))
        if s.date() < now.date() or now >= end:
            break
        n -= 1
    return n


def _daily_done(df: pd.DataFrame, now: dt.datetime) -> int:
    if len(df) and df.index[-1].date() == now.date() and now.time() < NSE_CLOSE:
        return len(df) - 1
    return len(df)


def _weekly_done(df: pd.DataFrame, now: dt.datetime) -> int:
    if len(df) and (df.index[-1].date() > now.date() or (df.index[-1].date() == now.date() and now.time() < NSE_CLOSE)):
        return len(df) - 1
    return len(df)


def _bar_label(ts: pd.Timestamp, tf: str) -> str:
    return (f"{ts:%d %b} {ts:%H:%M}" if tf in TF_MIN else f"wk to {ts:%d %b}" if tf == "1W" else f"{ts:%d %b}")


def _rows_for(u, tf: str, bars: pd.DataFrame, n_done: int, htf: int, ltp: float | None, d: pd.DataFrame | None = None) -> list[dict]:
    if len(bars) < 80:
        return []
    d = ta.indicators(bars.tail(700)) if d is None else d                 # d: precomputed indicators of bars.tail(700)
    n_done -= len(bars) - len(d)
    out = []
    for e in evaluate(d, n_done):
        side, i = e["side"], e["start"]
        dc = d.iloc[: (i + 1 if e["state"] == "forming" else n_done)]
        lv = ta.levels(dc)
        p = ta.plan(dc, lv, side, [])
        r, sig = dc.iloc[-1], d.iloc[i]
        price = float(ltp or d.close.iloc[-1])
        atr = float(r.atr) or 1e-9
        out.append(dict(
            symbol=u.symbol, name=u.name, sector=u.sector, cap=u.cap, key=u.key, tf=tf, side="BUY" if side > 0 else "SELL",
            state=e["state"], age=e["age"], at=_bar_label(d.index[i], tf), at_ts=d.index[i].isoformat(),
            signal_price=float(sig.close), ltp=price, move_pct=100 * (price / float(sig.close) - 1),
            move_atr=side * (price - float(sig.close)) / atr, atr=atr, trigger=e["trigger"], reentry=e["reentry"],
            vol_x=e["vol_x"], vol_ok=bool(e["vol_x"] is not None and e["vol_x"] >= VOL_X),
            htf=htf, htf_ok=htf == side, rsi=float(r.rsi), adx=float(r.adx), stretched=bool(r.rsi > 75 if side > 0 else r.rsi < 25),
            checks=dict(close=float(r.close), ema20=float(r.ema20), ema50=float(r.ema50), st=float(r.st), macdh=float(r.macdh),
                        rsi=float(r.rsi), adx=float(r.adx), pdi=float(r.pdi), ndi=float(r.ndi)),
            sl_hit=bool(side * (price - p["sl"]) <= 0), entry=p["entry"], sl=p["sl"], risk_pct=p["risk_pct"], t1=p["targets"][0], t2=p["targets"][1], rr2=p["rr"][1]))
    return out


# ---------------- scans ----------------
def _scan_intraday(progress) -> tuple[list[dict], int]:
    uni = build()
    uni = uni[(uni.segment == "Stock") & uni.fno].reset_index(drop=True)
    keys = list(uni.key)
    hist = data.daily(keys)
    q = data.quotes(keys)
    m5: dict = {}
    for i in range(0, len(keys), 25):                        # chunks, so the page can show progress
        m5.update(data.intraday_many(keys[i:i + 25], 5, 30, ttl=60))
        progress(min(i + 25, len(keys)), len(keys))
    now = dt.datetime.now()
    rows, ideas = [], []
    for u in uni.itertuples():
        bars = m5.get(u.key)
        if bars is None or len(bars) < 100:
            continue
        dD = data.with_today(hist.get(u.key, pd.DataFrame()), q.get(u.key))
        htf = _trend(ta.indicators(dD.tail(300))) if len(dD) >= 30 else 0
        ltp = (q.get(u.key) or {}).get("ltp")
        frames = {}
        for tf, mins in TF_MIN.items():
            b = data.resample(bars, f"{mins}min")
            try:
                frames[tf] = ta.indicators(b.tail(700)) if len(b) >= 80 else None
                rows += _rows_for(u, tf, b, _intraday_done(b, mins, now), htf, ltp, frames[tf])
            except Exception as e:
                log.debug("entries %s %s: %s", u.symbol, tf, e)
        try:
            prev = float(dD.close.iloc[-2]) if len(dD) > 1 and dD.index[-1].date() == now.date() else float(dD.close.iloc[-1]) if len(dD) else None
            x = intraday_ideas.idea(u, bars, frames, htf, ltp, prev)
            if x:
                ideas.append(x)
        except Exception as e:
            log.debug("ideas %s: %s", u.symbol, e)
    _state["intraday"]["ideas"] = ideas                     # intraday top ideas, from the same candles
    data.pack_intraday(keys)                                # past days' candles to the cloud once a day (fast restarts)
    return rows, len(uni)


def _scan_swing(progress) -> tuple[list[dict], int]:
    uni = build()
    uni = uni[uni.segment == "Stock"].reset_index(drop=True)
    keys = list(uni.key)
    progress(0, len(keys))
    hist = data.daily(keys, progress=lambda done, total: progress(done, total))
    q = data.quotes(keys)
    now = dt.datetime.now()
    rows, n = [], 0
    for u in uni.itertuples():
        dD = data.with_today(hist.get(u.key, pd.DataFrame()), q.get(u.key))
        if len(dD) < 120 or float((dD.close * dD.volume).tail(20).mean() / 1e7) < MIN_TURNOVER:
            continue
        n += 1
        dW = data.resample(dD, "W-FRI")
        iW = ta.indicators(dW.tail(300)) if len(dW) >= 30 else None
        ltp = (q.get(u.key) or {}).get("ltp")
        try:
            rows += _rows_for(u, "1D", dD, _daily_done(dD, now), _trend(iW.iloc[:_weekly_done(dW.tail(300), now)]) if iW is not None else 0, ltp)
            rows += _rows_for(u, "1W", dW, _weekly_done(dW, now), 0, ltp)
        except Exception as e:
            log.debug("entries %s swing: %s", u.symbol, e)
    progress(len(keys), len(keys))
    return rows, n


SCANS = {"intraday": _scan_intraday, "swing": _scan_swing}
_state: dict = {g: dict(rows=None, asof=0.0, universe=0, busy=False, done=0, total=0, error=None, want=0.0, force=False, ideas=None) for g in GROUPS}
_lock = threading.Lock()
_thread = None


def _due(g: str, now: dt.datetime) -> bool:
    s = _state[g]
    if s["rows"] is None or s["force"]:
        return True
    asof = dt.datetime.fromtimestamp(s["asof"])
    if g == "intraday":
        # right after each 15-minute bar closes (09:30, 09:45 ... 15:30): one 5-minute download per stock serves all three
        open_ = dt.datetime.combine(now.date(), dt.time(9, 15))
        if now.weekday() >= 5 or now < open_:
            return False                                         # nothing new until the next session
        mins = int((min(now, dt.datetime.combine(now.date(), NSE_CLOSE)) - open_).total_seconds() // 60)
        boundary = open_ + dt.timedelta(minutes=mins - mins % 15, seconds=20)
        return now >= boundary > asof
    if market.market_open("NSE", now):
        return (now - asof).total_seconds() >= 300
    close = dt.datetime.combine(now.date(), NSE_CLOSE) + dt.timedelta(seconds=20)
    return now.weekday() < 5 and now >= close > asof


def _save():
    try:
        CACHE.mkdir(exist_ok=True)
        snap = {g: dict(rows=st["rows"], asof=st["asof"], universe=st["universe"], ideas=st.get("ideas")) for g, st in _state.items() if st["rows"] is not None}
        tmp = FILE.with_suffix(".tmp")
        with open(tmp, "wb") as f:
            pickle.dump(snap, f)
        tmp.replace(FILE)
        import cachesync
        cachesync.changed(FILE.name)
    except Exception as e:
        log.warning("entries save: %s", e)


_loaded = False


def _load():
    """Last saved results (up to 4 days old: covers a weekend) for groups that have none yet."""
    global _loaded
    if _loaded:
        return
    _loaded = True
    try:
        with open(FILE, "rb") as f:
            snap = pickle.load(f)
        for g, v in snap.items():
            if g in _state and _state[g]["rows"] is None and time.time() - v["asof"] < 4 * 86400:
                _state[g].update(rows=v["rows"], asof=v["asof"], universe=v["universe"], ideas=v.get("ideas"))
                if g == "intraday" and v.get("ideas") is None:
                    _state[g]["force"] = True                 # saved before intraday ideas existed: refresh once
    except FileNotFoundError:
        pass
    except Exception as e:
        log.warning("entries load: %s", e)


def _auto(now: dt.datetime) -> bool:
    return now.weekday() < 5 and AUTO[0] <= now.time() <= AUTO[1]


def _run(g: str):
    s = _state[g]
    s.update(busy=True, force=False, error=None)

    def progress(done, total):
        s["done"], s["total"] = done, total
    try:
        with data.HEAVY:                                         # one big scan at a time (memory)
            rows, n = SCANS[g](progress)
        s.update(rows=rows, universe=n, asof=time.time())
        _save()
    except Exception as e:
        log.warning("entries %s: %s", g, e)
        s["error"] = f"{type(e).__name__}: {e}"
        s["asof"] = s["asof"] or 0.0
    finally:
        s["busy"] = False


def _loop():
    while True:
        now = dt.datetime.now()
        order = ("intraday", "swing") if market.market_open("NSE", now) else ("swing", "intraday")   # in session the
        for g in order:                                          # intraday picks go first; swing's daily bars change slowly
            s = _state[g]
            if time.time() - s["want"] > IDLE and not _auto(now):
                continue
            if _due(g, now) and (s["rows"] is None or s["force"] or data.LIMIT.budget_ok(0.6)):
                _run(g)
        time.sleep(5)


def _ensure():
    global _thread
    with _lock:
        if _thread is None or not _thread.is_alive():
            _thread = threading.Thread(target=_loop, name="entries-scan", daemon=True)
            _thread.start()


def _clean(x):
    """NaN / inf -> None so the row is valid JSON."""
    if isinstance(x, dict):
        return {k: _clean(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_clean(v) for v in x]
    if isinstance(x, (float, np.floating)):
        return float(x) if np.isfinite(x) else None
    return x


def start():
    """With the app: show the last saved results at once and keep both scans fresh during market hours."""
    _load()
    _ensure()


def ideas(force: bool = False) -> dict:
    """Intraday top ideas (computed by the intraday scan). Looking keeps the scan fresh, like the Fresh entries page."""
    _load()
    s = _state["intraday"]
    s["want"] = time.time()
    if force and not s["busy"]:
        s["force"] = True
    _ensure()
    return dict(status="ready" if s.get("ideas") is not None else "loading", busy=s["busy"], progress=[s["done"], s["total"]],
                error=s["error"], asof=s["asof"] or None, rows=[_clean(r) for r in s.get("ideas") or []],
                weights=dict(w15=intraday_ideas.W15, w1h=intraday_ideas.W1H, w5=intraday_ideas.W5, trend=intraday_ideas.TREND_W,
                             vwap=intraday_ideas.VWAP_PTS, orb=intraday_ideas.ORB_PTS, daily=intraday_ideas.HTF_PTS,
                             volume=intraday_ideas.VOL_PTS))


def payload(group: str, force: bool = False) -> dict:
    if group not in GROUPS:
        raise ValueError(f"group must be one of {list(GROUPS)}")
    _load()
    s = _state[group]
    s["want"] = time.time()
    if force and not s["busy"]:
        s["force"] = True
    _ensure()
    return dict(group=group, timeframes=GROUPS[group], status="ready" if s["rows"] is not None else "loading",
                busy=s["busy"], progress=[s["done"], s["total"]], error=s["error"], universe=s["universe"],
                asof=s["asof"] or None, rows=[_clean(r) for r in s["rows"] or []], vol_x=VOL_X, max_age=MAX_AGE,
                rules=[dict(key=k, buy=lab[0], sell=lab[1]) for k, lab, *_ in RULES])
