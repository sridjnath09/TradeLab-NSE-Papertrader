"""Live prices and the paper engine loop.

Prices: one Upstox WebSocket (Market Data Feed V3, read-only) streams every instrument anyone is looking at, so
screens update on every trade and don't use the REST rate limit. Anything the feed hasn't delivered recently falls back
to one bulk REST quote (cached a few seconds while markets are open, 15 minutes while closed).

Engine: a background thread, every ENGINE_EVERY seconds, replays missed candles after a gap (catchup), then feeds live
quotes to engine.tick(): fills limit orders, trails stops, exits on stop-loss / target / MIS square-off. It runs
whatever page is open (or none), as long as the server is awake.
"""
from __future__ import annotations

import collections
import datetime as dt
import logging
import threading
import time

import catchup
import engine
import market
from feed import LiveFeed

log = logging.getLogger("live")
ENGINE_EVERY, FEED_MAX_AGE = 2.0, 20.0
INDEX_KEYS = {"NIFTY 50": "NSE_INDEX|Nifty 50", "SENSEX": "BSE_INDEX|SENSEX", "BANK NIFTY": "NSE_INDEX|Nifty Bank",
              "INDIA VIX": "NSE_INDEX|India VIX"}

_feed: LiveFeed | None = None
_feed_err: str | None = None
_feed_lock = threading.Lock()
_rest: dict[str, tuple[float, dict]] = {}          # key -> (fetched at, quote)
_rest_lock = threading.Lock()
_events: collections.deque = collections.deque(maxlen=200)
_seq = 0


def markets_open() -> bool:
    return market.market_open("NSE") or market.market_open("MCX")


def feed() -> LiveFeed | None:
    """Start the Upstox WebSocket on first use. If it can't connect, REST quotes keep everything working."""
    global _feed, _feed_err
    with _feed_lock:
        if _feed is None and _feed_err is None:
            try:
                f = LiveFeed(record=False)
                f.start(list(INDEX_KEYS.values()))
                _feed = f
            except Exception as e:
                _feed_err = f"{type(e).__name__}: {e}"
                log.warning("live feed unavailable: %s", _feed_err)
    return _feed


def feed_status() -> dict:
    f = _feed
    return dict(connected=bool(f and f.connected), last_msg=f.last_msg if f else 0, error=_feed_err,
                keys=len(f.keys) if f else 0)


def watch(keys) -> None:
    f = feed()
    if f:
        f.watch([k for k in keys if k][:1500])


def _rest_quotes(keys: list[str]) -> dict:
    ttl = 4 if markets_open() else 900
    now = time.time()
    with _rest_lock:
        out = {k: _rest[k][1] for k in keys if k in _rest and now - _rest[k][0] < ttl}
    need = [k for k in keys if k not in out]
    if need:
        try:
            got = market.quotes(need)
        except Exception as e:
            log.warning("REST quotes failed: %s", e)
            got = {}
        with _rest_lock:
            for k, q in got.items():
                _rest[k] = (now, q)
        out.update(got)
    return out


def quotes(keys, fresh: bool = False) -> dict[str, dict]:
    """key -> {ltp, bid, ask, prev_close, chg}. fresh=True (order fills) always asks the REST API for depth."""
    keys = [k for k in dict.fromkeys(keys) if k]
    if not keys:
        return {}
    if fresh:
        try:
            q = market.quotes(keys)
        except Exception:
            q = {}
        return {k: _with_chg(v) for k, v in q.items()}
    watch(keys)
    f = feed()
    out, stale = (f.snapshot(keys, FEED_MAX_AGE) if f else ({}, keys))
    if not markets_open():
        stale = [k for k in keys if k not in out or not out[k].get("prev_close")]
    if stale:
        rest = _rest_quotes(stale)
        for k in stale:
            if k in rest:
                out[k] = {**rest[k], **{x: y for x, y in (out.get(k) or {}).items() if y is not None}}
    # the feed's previous close can be missing for a moment after subscribing: fill it from REST
    missing_prev = [k for k in out if not out[k].get("prev_close")]
    if missing_prev:
        rest = _rest_quotes(missing_prev)
        for k in missing_prev:
            if rest.get(k, {}).get("prev_close"):
                out[k]["prev_close"] = rest[k]["prev_close"]
    return {k: _with_chg(v) for k, v in out.items()}


def _with_chg(q: dict) -> dict:
    q = dict(q)
    q.pop("ts", None)
    ltp, prev = q.get("ltp"), q.get("prev_close")
    q["chg"] = (ltp - prev) if ltp and prev else None
    q["chg_pct"] = (ltp / prev - 1) * 100 if ltp and prev else None
    return q


# ---------------- events (fills, stops, targets) ----------------
def add_event(text: str, kind: str = "info", link: str | None = None):
    """Toast it live and keep it for the notification bell (saved in the paper DB, so it survives restarts)."""
    global _seq
    nid = None
    try:
        nid = engine.add_notification(text, kind, link)
    except Exception as e:                               # a DB hiccup must never stop the fill / alert itself
        log.warning("notification not saved: %s", e)
    _seq += 1
    _events.append(dict(seq=_seq, id=nid, at=dt.datetime.now().strftime("%H:%M:%S"), text=text, kind=kind, link=link))
    log.info("event: %s", text)


def events_since(seq: int) -> list[dict]:
    return [e for e in _events if e["seq"] > seq]


def last_seq() -> int:
    return _seq


# ---------------- settings ----------------
def setting(name: str) -> bool:
    default = {"square_off": "1", "allow_off_hours": "0"}[name]
    return engine.kv_get(name, default) == "1"


def can_trade(key: str) -> tuple[bool, str]:
    prefix = "MCX" if str(key).startswith("MCX") else "NSE"
    if market.market_open(prefix) or setting("allow_off_hours"):
        return True, ""
    return False, (f"{'MCX' if prefix == 'MCX' else 'NSE/BSE'} is closed, so prices are stale. Turn on “Allow orders "
                   "outside market hours” in Settings to test anyway.")


# ---------------- engine loop ----------------
def _engine_loop():
    while True:
        try:
            keys = engine.watched_keys()
            if keys and not engine.daemon_alive():     # the old AI assistant process manages positions when running
                for e in catchup.run():                 # stops / targets that fired while the server was asleep
                    add_event(f"(while away) {e}", _kind(e), "portfolio")
                q = quotes(keys)
                catchup.mark_checked()
                for e in engine.tick(q, setting("square_off")):
                    add_event(e, _kind(e), "portfolio")
        except Exception as e:
            log.warning("engine loop: %s", e)
        time.sleep(ENGINE_EVERY)


def _kind(text: str) -> str:
    t = text.lower()
    return "loss" if ("sl hit" in t or "rejected" in t) else "profit" if "target" in t else "info"


_engine_thread: threading.Thread | None = None


def start():
    global _engine_thread
    import cachesync
    cachesync.restore()                                 # hosted: daily candles from before the restart
    from scanner import data as _data
    _data.unpack_intraday()                             # today's 5-minute history, so intraday scans start warm
    engine.init()
    feed()
    if _engine_thread is None or not _engine_thread.is_alive():
        _engine_thread = threading.Thread(target=_engine_loop, name="paper-engine", daemon=True)
        _engine_thread.start()
    from api import trending_oi
    trending_oi.start_watch()                           # live breakout alerts (Trending OI)
    from scanner import entries
    entries.start()                                     # Fresh entries: saved results now, kept fresh in market hours
    from scanner import swing
    swing.start()                                       # Swing top 5: after each close (+ track record)
    from scanner import oi_track
    oi_track.watch([])                                  # index option-chain snapshots from the open (OI change windows)
    import keepawake
    keepawake.start()                                   # hosted: no sleeping during market hours
    from scanner import futures
    futures.start()                                     # Stock futures picks (after swing; one heavy scan at a time)
