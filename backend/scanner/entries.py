"""The intraday scan behind Top ideas → Intraday: every F&O stock's 5-minute candles (30 days, one download per stock,
past days cached for the day), resampled to 15m / 30m / 1h, scored by `scanner.intraday_ideas`.

Runs right after each 15-minute bar closes on weekdays in market hours (and on demand when the page asks), keeps the
last result in .cache/entries.pkl (synced to the cloud by cachesync) so a restart shows it at once. Only the equity
candles are used: no stock futures or options data is fetched here.

(This module used to run the "Fresh entries" scans as well; that page was removed to keep the app light.)
"""
from __future__ import annotations

import datetime as dt
import logging
import pickle
import threading
import time

import numpy as np
import pandas as pd

from scanner import data, intraday_ideas, ta
from scanner.universe import CACHE, build

log = logging.getLogger("entries")

TF_MIN = {"15m": 15, "30m": 30, "1h": 60}
NSE_CLOSE = dt.time(15, 30)
IDLE = 15 * 60                            # refresh on demand for this long after the page was last open
AUTO = (dt.time(9, 0), dt.time(15, 45))   # weekdays: kept fresh in market hours whether or not anyone is looking
FILE = CACHE / "entries.pkl"


def _trend(d: pd.DataFrame | None) -> int:
    """Higher-timeframe direction: +1 when price is above the 20 EMA with Supertrend up, -1 the mirror, else 0."""
    if d is None or len(d) < 30:
        return 0
    r = d.iloc[-1]
    return 1 if r.close > r.ema20 and r.st_dir == 1 else -1 if r.close < r.ema20 and r.st_dir == -1 else 0


def _download(progress) -> tuple[pd.DataFrame, dict]:
    """The slow, network-bound part (~25 MB of candles, more as DataFrames). Runs INSIDE data.HEAVY: done outside it,
    the download stacked on top of a swing / futures / scanner peak and pushed the 512 MB instance over its limit."""
    uni = build()
    uni = uni[(uni.segment == "Stock") & uni.fno].reset_index(drop=True)
    keys = list(uni.key)
    m5: dict = {}
    for i in range(0, len(keys), 25):                        # chunks, so the page can show progress
        m5.update(data.intraday_many(keys[i:i + 25], 5, 30, ttl=60))
        progress(min(i + 25, len(keys)), len(keys))
    return uni, m5


def _scan(progress, got: tuple | None = None) -> tuple[list[dict], int]:
    uni, m5 = got or _download(progress)
    keys = list(uni.key)
    hist = data.daily(keys)
    q = data.quotes(keys)
    now = dt.datetime.now()
    ideas = []
    for u in uni.itertuples():
        bars = m5.get(u.key)
        if bars is None or len(bars) < 100:
            continue
        dD = data.with_today(hist.get(u.key, pd.DataFrame()), q.get(u.key))
        htf = _trend(ta.indicators(dD.tail(300))) if len(dD) >= 30 else 0
        ltp = (q.get(u.key) or {}).get("ltp")
        try:
            frames = {}
            for tf, mins in TF_MIN.items():
                b = data.resample(bars, f"{mins}min")
                frames[tf] = ta.indicators(b.tail(700)) if len(b) >= 80 else None
            prev = (float(dD.close.iloc[-2]) if len(dD) > 1 and dD.index[-1].date() == now.date()
                    else float(dD.close.iloc[-1]) if len(dD) else None)
            x = intraday_ideas.idea(u, bars, frames, htf, ltp, prev)
            if x:
                ideas.append(x)
        except Exception as e:
            log.debug("ideas %s: %s", u.symbol, e)
    data.pack_intraday(keys)                                # past days' candles to the cloud once a day (fast restarts)
    return ideas, len(uni)


_state: dict = dict(ideas=None, asof=0.0, universe=0, busy=False, done=0, total=0, error=None, want=0.0, force=False)
_lock = threading.Lock()
_thread = None


def _due(now: dt.datetime) -> bool:
    if _state["ideas"] is None or _state["force"]:
        return True
    asof = dt.datetime.fromtimestamp(_state["asof"])
    # right after each 15-minute bar closes (09:30, 09:45 ... 15:30)
    open_ = dt.datetime.combine(now.date(), dt.time(9, 15))
    if now.weekday() >= 5 or now < open_:
        return False                                         # nothing new until the next session
    mins = int((min(now, dt.datetime.combine(now.date(), NSE_CLOSE)) - open_).total_seconds() // 60)
    boundary = open_ + dt.timedelta(minutes=mins - mins % 15, seconds=20)
    return now >= boundary > asof


def _save():
    try:
        CACHE.mkdir(exist_ok=True)
        tmp = FILE.with_suffix(".tmp")
        with open(tmp, "wb") as f:
            pickle.dump(dict(ideas=_state["ideas"], asof=_state["asof"], universe=_state["universe"]), f)
        tmp.replace(FILE)
        import cachesync
        cachesync.changed(FILE.name)
    except Exception as e:
        log.warning("entries save: %s", e)


_loaded = False


def _load():
    """Last saved ideas (up to 4 days old: covers a weekend). Older formats are ignored (a fresh scan runs)."""
    global _loaded
    if _loaded:
        return
    _loaded = True
    try:
        with open(FILE, "rb") as f:
            snap = pickle.load(f)
        if _state["ideas"] is None and snap.get("ideas") is not None and time.time() - snap.get("asof", 0) < 4 * 86400:
            _state.update(ideas=snap["ideas"], asof=snap["asof"], universe=snap.get("universe", 0))
    except FileNotFoundError:
        pass
    except Exception as e:
        log.warning("entries load: %s", e)


def _auto(now: dt.datetime) -> bool:
    return now.weekday() < 5 and AUTO[0] <= now.time() <= AUTO[1]


def _run():
    _state.update(busy=True, force=False, error=None)

    def progress(done, total):
        _state["done"], _state["total"] = done, total
    try:
        with data.background(), data.HEAVY:                  # pages first on the API budget; one big job at a time
            got = _download(progress)                        # (memory: the download is part of this job's peak)
            ideas, n = _scan(progress, got)
            del got
        _state.update(ideas=ideas, universe=n, asof=time.time())
        _save()
    except Exception as e:
        log.warning("intraday scan: %s", e)
        _state["error"] = f"{type(e).__name__}: {e}"
    finally:
        _state["busy"] = False
        data.release_memory()                            # give the scan's memory back before the next job


def _loop():
    while True:
        now = dt.datetime.now()
        if (time.time() - _state["want"] <= IDLE or _auto(now)) and _due(now) and not data.sync_pending() and \
                (_state["ideas"] is None or _state["force"] or data.LIMIT.budget_ok(0.6)):
            _run()
        time.sleep(5)


def _ensure():
    global _thread
    with _lock:
        if _thread is None or not _thread.is_alive():
            _thread = threading.Thread(target=_loop, name="intraday-scan", daemon=True)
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
    """With the app: show the last saved ideas at once and keep them fresh during market hours."""
    _load()
    _ensure()


def ideas(force: bool = False) -> dict:
    """Intraday top ideas. Looking keeps the scan fresh outside the automatic hours too."""
    _load()
    _state["want"] = time.time()
    if force and not _state["busy"]:
        _state["force"] = True
    _ensure()
    return dict(status="ready" if _state["ideas"] is not None else "loading", busy=_state["busy"],
                progress=[_state["done"], _state["total"]], error=_state["error"], asof=_state["asof"] or None,
                rows=[_clean(r) for r in _state["ideas"] or []],
                weights=dict(w15=intraday_ideas.W15, w1h=intraday_ideas.W1H, w5=intraday_ideas.W5, trend=intraday_ideas.TREND_W,
                             vwap=intraday_ideas.VWAP_PTS, orb=intraday_ideas.ORB_PTS, daily=intraday_ideas.HTF_PTS,
                             volume=intraday_ideas.VOL_PTS))
