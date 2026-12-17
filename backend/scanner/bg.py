"""Background scanning: one thread per app process keeps the latest scan for each requested (segments, intraday)
combination, so the page never waits (or greys out) for a re-scan.

- Re-scans every INTERVAL seconds while NSE or MCX is open, and only while someone has viewed the page in the last
  IDLE seconds (no wasted Upstox calls when nobody is looking).
- `request(..., force=True)` (the Refresh button) schedules an immediate background re-scan.
- Only the very first scan for a combination runs in the foreground (there is nothing to show yet).
The thread never touches Streamlit; it only calls the scanner and stores results.
"""
from __future__ import annotations

import threading
import time

import pandas as pd

import market
from scanner import data, scan

INTERVAL, IDLE = 120, 600
_lock = threading.Lock()                  # one scan at a time (shared Upstox budget, shared caches)
_state: dict = {"result": {}, "asof": {}, "want": {}, "force": set(), "error": None, "busy": None}
_thread: threading.Thread | None = None


def _run(job: tuple, reuse_fresh: bool = False) -> pd.DataFrame:
    segments, intraday = job
    with _lock:
        if reuse_fresh and job in _state["result"] and time.time() - _state["asof"].get(job, 0) < 60:
            return _state["result"][job]                 # the background thread just finished this one
        _state["busy"] = job
        try:
            with data.HEAVY:                             # never alongside swing / futures / the intraday scan (memory)
                df = scan.run(segments)
            df = scan.confirm_intraday(df) if intraday else df
            df.attrs["asof"] = time.time()
            _state["result"][job], _state["asof"][job], _state["error"] = df, df.attrs["asof"], None
            return df
        except Exception as e:                       # keep showing the last good scan
            _state["error"] = f"{type(e).__name__}: {e}"
            raise
        finally:
            _state["busy"] = None


def _loop():
    while True:
        now = time.time()
        live = market.market_open("NSE") or market.market_open("MCX")
        for job, seen in list(_state["want"].items()):
            if now - seen > IDLE:
                continue
            forced = job in _state["force"]
            due = forced or (live and now - _state["asof"].get(job, 0) >= INTERVAL)
            if due:
                _state["force"].discard(job)
                try:
                    with data.background():              # the page asked for it earlier; its re-scans are background
                        _run(job)
                except Exception:
                    pass
        time.sleep(2)


def _ensure_thread():
    global _thread
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_loop, name="scanner-bg", daemon=True)
        _thread.start()


def request(segments: tuple, intraday: bool, force: bool = False, keep_fresh: bool = True) -> pd.DataFrame | None:
    """Return the latest result (if any). keep_fresh=True registers interest so background re-scans continue."""
    job = (tuple(segments), bool(intraday))
    if keep_fresh or force:
        _state["want"][job] = time.time()
    if force:
        _state["force"].add(job)
    _ensure_thread()
    return _state["result"].get(job)


def prefetch(segments: tuple, intraday: bool):
    """Scan a universe in the background once (if it has never been scanned), so switching to it is instant."""
    job = (tuple(segments), bool(intraday))
    if job not in _state["result"] and job != _state["busy"]:
        _state["want"].setdefault(job, time.time())
        _state["force"].add(job)
        _ensure_thread()


def first_scan(segments: tuple, intraday: bool) -> pd.DataFrame:
    """Foreground scan when nothing exists yet (waits if the background thread is already doing it)."""
    job = (tuple(segments), bool(intraday))
    if job in _state["result"]:
        return _state["result"][job]
    return _run(job, reuse_fresh=True)


def asof(segments: tuple, intraday: bool) -> float:
    return _state["asof"].get((tuple(segments), bool(intraday)), 0.0)


def status() -> dict:
    return dict(busy=_state["busy"] is not None, error=_state["error"])
