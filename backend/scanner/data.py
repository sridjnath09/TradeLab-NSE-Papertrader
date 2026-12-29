"""Fast, rate-limited market data for the scanner.

- Daily history (~420 sessions) for every instrument: fetched in parallel once a day, kept on disk (.cache/).
- Live quotes (price, today's OHLC, volume, OI, previous OI) for the whole universe in a few bulk calls.
- Intraday candles (with OI for futures) on demand for the shortlist / the chart.
Upstox limits (standard APIs): 50/s, 500/min, 2000/30 min - the limiter stays under all three.
"""
from __future__ import annotations

import collections
import contextlib
import concurrent.futures as cf
import datetime as dt
import logging
import pickle
import threading
import time

import certifi
import pandas as pd
import urllib3
import upstox_client
from upstox_client.rest import ApiException

import market
from scanner.universe import CACHE

COLS = ["ts", "open", "high", "low", "close", "volume", "oi"]


class Limiter:
    """Client-side limits kept well below Upstox's (50/s, 500/min, 2000/30 min per account), leaving room for the
    paper-trader page and anything else using the same account."""
    def __init__(self, rules=((1, 15), (60, 400), (1800, 1600))):   # >=20% under Upstox's 50/s, 500/min, 2000/30 min
        self.rules, self.hits, self.lock = rules, collections.deque(), threading.Lock()

    def used(self, window: float) -> int:
        now = time.time()
        with self.lock:
            return sum(1 for t in self.hits if now - t < window)

    def budget_ok(self, frac: float = 0.7) -> bool:
        """False when optional fetches should wait (usage above `frac` of the per-minute or 30-minute cap)."""
        return all(self.used(w) < frac * cap for w, cap in self.rules[1:]) and time.time() >= throttled_until

    BG_SHARE = 0.7                                   # background jobs may use 70% of each cap; 30% is kept for pages

    def wait(self, background: bool = False):
        while True:
            with self.lock:
                now = time.time()
                while self.hits and now - self.hits[0] > self.rules[-1][0]:
                    self.hits.popleft()
                sleep = 0.0
                for window, cap in self.rules:
                    cap = max(1, int(cap * self.BG_SHARE)) if background else cap
                    inside = [t for t in self.hits if now - t < window] if window < self.rules[-1][0] else self.hits
                    if len(inside) >= cap:
                        sleep = max(sleep, window - (now - inside[0]) + 0.01)
                if sleep == 0:
                    self.hits.append(now)
                    return
            time.sleep(min(sleep, 5))


log = logging.getLogger("data")
LIMIT = Limiter()
_local = threading.local()


@contextlib.contextmanager
def background():
    """Mark the calls made in this thread as background work (scans, replays, the daily top-up): they leave part of
    the API budget free so a page's own requests are never stuck behind them."""
    prev = getattr(_local, "bg", False)
    _local.bg = True
    try:
        yield
    finally:
        _local.bg = prev


def is_background() -> bool:
    return getattr(_local, "bg", False)


def _mark(flag: bool):
    _local.bg = flag


def pool(n: int) -> cf.ThreadPoolExecutor:
    """A thread pool whose workers inherit the caller's background mark."""
    return cf.ThreadPoolExecutor(n, initializer=_mark, initargs=(is_background(),))
throttled_until = 0.0          # set when Upstox says "too many requests"; the UI shows it
_client = None


def client() -> upstox_client.ApiClient:
    """Scanner's own Upstox client: 16 parallel connections and NO silent urllib3 retries - by default the SDK obeys
    a 429's Retry-After by sleeping inside the request, which freezes the app for minutes without saying why."""
    global _client
    if _client is None:
        c = upstox_client.ApiClient(market.client().configuration)
        c.rest_client.pool_manager = urllib3.PoolManager(num_pools=4, maxsize=16, retries=False,
                                                         cert_reqs="CERT_REQUIRED", ca_certs=certifi.where())
        _client = c
    return _client


class Throttled(RuntimeError):
    pass


def _call(fn, *a, **kw):
    global throttled_until
    kw.setdefault("_request_timeout", 20)          # the SDK has no default timeout: never hang a worker
    for attempt in range(4):
        if time.time() < throttled_until:
            raise Throttled(f"Upstox rate limit - retry after {dt.datetime.fromtimestamp(throttled_until):%H:%M:%S}")
        LIMIT.wait(is_background())
        try:
            return fn(*a, **kw)
        except ApiException as e:
            if e.status == 429:
                wait = float((e.headers or {}).get("Retry-After") or 0) if hasattr(e, "headers") else 0
                _log_429(fn, e, wait)
                if wait > 20 or attempt == 3:
                    throttled_until = time.time() + max(wait, 30)
                    raise Throttled(f"Upstox rate limit - retry after {dt.datetime.fromtimestamp(throttled_until):%H:%M:%S}")
                time.sleep(max(wait, 2 + 3 * attempt))
                continue
            raise
        except Exception as e:                     # timeouts / dropped connections: retry, then give up
            if attempt < 2 and "imeout" in type(e).__name__ + str(e):
                continue
            raise


def _frame(candles) -> pd.DataFrame:
    df = pd.DataFrame([c[:7] for c in candles or []], columns=COLS)
    if df.empty:
        return df
    df["ts"] = pd.to_datetime(df.ts.str[:19])
    return df.sort_values("ts").drop_duplicates("ts").set_index("ts")


def _log_429(fn, e, wait):
    """Record every rate-limit response (which call, what Upstox said, our own usage) in .cache/ratelimit.log."""
    try:
        CACHE.mkdir(exist_ok=True)
        hdr = {k: v for k, v in (e.headers or {}).items() if "limit" in k.lower() or "retry" in k.lower()}
        with open(CACHE / "ratelimit.log", "a") as f:
            f.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {getattr(fn, '__name__', fn)} retry={wait} "
                    f"used_1m={LIMIT.used(60)} used_30m={LIMIT.used(1800)} headers={hdr} body={str(e.body)[:300]}\n")
    except Exception:
        pass


# ---------------- daily history ----------------
# One permanent store (key -> daily candles). Past candles never change, so the full ~2-year download happens only
# the first time an instrument is seen. Each new day the last completed candle(s) for EVERY instrument come from the
# bulk OHLC quote (up to 500 instruments per request: ~2 requests instead of ~540). Only an instrument that still
# has a gap (e.g. app closed for several days) gets an individual top-up of its last few weeks.
STORE = CACHE / "daily_store.pkl"
_daily_mem: dict = {}
HEAVY = threading.Lock()     # held by the whole-universe scans (entries, swing, futures) so their memory peaks never add up
_daily_lock = threading.Lock()


def _hist_daily(key: str, days: int = 610) -> pd.DataFrame:
    api = upstox_client.HistoryV3Api(client())
    today = dt.date.today()
    r = _call(api.get_historical_candle_data1, key, "days", 1, today.isoformat(),
              (today - dt.timedelta(days=days)).isoformat())
    return _frame(r.data.candles)


def _load_store() -> dict:
    if STORE.exists():
        return pickle.loads(STORE.read_bytes())
    olds = sorted(CACHE.glob("daily_2*.pkl"))              # migrate the old per-day cache instead of re-downloading
    return {"data": pickle.loads(olds[-1].read_bytes()) if olds else {}, "synced": None}


def _save_store(store: dict):
    CACHE.mkdir(exist_ok=True)
    tmp = STORE.with_suffix(".tmp")
    tmp.write_bytes(pickle.dumps({"data": dict(store["data"]), "synced": store["synced"]}))
    tmp.replace(STORE)
    for old in CACHE.glob("daily_2*.pkl"):
        old.unlink(missing_ok=True)
    import cachesync                                   # hosted: keep a copy across restarts
    cachesync.changed(STORE.name)


def _bulk_daily_bars(keys: list[str]) -> dict[str, list[tuple]]:
    """key -> [(date, open, high, low, close, volume)] for the previous and the current/latest session, 500 per call."""
    api = upstox_client.MarketQuoteV3Api(client())
    out: dict[str, list[tuple]] = {}
    for i in range(0, len(keys), 500):
        data = _call(api.get_market_quote_ohlc, "1d", instrument_key=",".join(keys[i:i + 500])).data or {}
        for v in data.values():
            v = v.to_dict()
            bars = []
            for part in ("prev_ohlc", "live_ohlc"):
                o = v.get(part) or {}
                if o.get("ts") and o.get("close"):
                    day = dt.datetime.fromtimestamp(o["ts"] / 1000).date()
                    bars.append((day, o.get("open"), o.get("high"), o.get("low"), o.get("close"), o.get("volume") or 0))
            out[v.get("instrument_token")] = bars
    return out


def _append(df: pd.DataFrame, bars: list[tuple], before: dt.date) -> pd.DataFrame:
    last = df.index[-1].date() if len(df) else dt.date.min
    new = [b for b in bars if last < b[0] < before]
    if not new:
        return df
    add = pd.DataFrame([dict(open=b[1], high=b[2], low=b[3], close=b[4], volume=b[5], oi=0) for b in new],
                       index=pd.DatetimeIndex([pd.Timestamp(b[0]) for b in new], name="ts"))
    return pd.concat([df, add]).sort_index()


def _recent_or_none(k: str) -> pd.DataFrame | None:
    try:
        return _hist_daily(k, days=30)
    except Exception:                                    # throttled / not found: tried again tomorrow
        return None


def _last_sessions(data: dict, today: dt.date) -> dict:
    """The last completed session per exchange, from one reference history each (Nifty for NSE/BSE, the most recent
    MCX contract in the store for MCX). Needed because the bulk quote no longer carries the previous day's candle."""
    out = {}
    mcx = max((k for k in data if k.startswith("MCX_FO") and len(data[k])), key=lambda k: data[k].index[-1], default=None)
    for ex, key in (("NSE", "NSE_INDEX|Nifty 50"), ("MCX", mcx)):
        if not key:
            continue
        try:
            h = _hist_daily(key, days=10)
            done = [d for d in h.index.date if d < today]
            if done:
                out[ex] = max(done)
        except Exception:
            pass
    return out


_sync = dict(thread=None, retry_at=0.0)
STRAGGLERS = 5                 # instruments that may stay behind after the daily top-up without a retry


def _ensure_sync(today: dt.date):
    """Start the day's top-up once (call with _daily_lock held or after loading the store)."""
    if _daily_mem.get("synced") == today or not _daily_mem.get("data") or time.time() < _sync["retry_at"]:
        return
    t = _sync["thread"]
    if t is None or not t.is_alive():
        _sync["thread"] = threading.Thread(target=_sync_daily, args=(today,), name="daily-sync", daemon=True)
        _sync["thread"].start()


def sync_pending() -> bool:
    """True while today's top-up hasn't finished (the heavy daily-chart jobs wait for it rather than compute twice).
    False again after a failure, so a bad API day never blocks them for long (retried 10 minutes later)."""
    today = dt.date.today()
    with _daily_lock:
        if not _daily_mem:
            _daily_mem.update(_load_store())
        _ensure_sync(today)
    return _daily_mem.get("synced") != today and time.time() >= _sync["retry_at"]


def _sync_daily(today: dt.date):
    """New day: append the last completed sessions to every stored instrument, without holding the store lock while
    downloading (pages keep reading yesterday's history meanwhile), then ask the daily-chart jobs to recompute.
    Upstox's bulk quote stopped sending the previous day's candle (Dec 2026), so most days this is one history call
    per instrument (~540, ~2 minutes inside the background share of the rate limit)."""
    with background():
        try:
            with _daily_lock:
                snap = dict(_daily_mem["data"])
            bars = _bulk_daily_bars(list(snap))
            upd = {k: _append(snap[k], b, before=today) for k, b in bars.items() if k in snap}
            cur = {**snap, **upd}
            done_days = [d for b in bars.values() for d, *_ in b if d < today]
            refs = _last_sessions(cur, today) if not done_days else {"NSE": max(done_days), "MCX": max(done_days)}
            exch = lambda k: "MCX" if k.startswith("MCX") else "NSE"
            gaps = [k for k, df in cur.items() if refs.get(exch(k)) and len(df)
                    and refs[exch(k)] - dt.timedelta(days=10) <= df.index[-1].date() < refs[exch(k)]]
            # behind the last session, but not by more than 10 days (older = expired / delisted: not re-asked daily).
            # Not filtered on the bulk quote: before the open (and around midnight) it returns nothing at all
            with pool(8) as ex:
                for k, recent in zip(gaps, ex.map(_recent_or_none, gaps)):
                    if recent is not None and len(recent):
                        recent = recent[recent.index.date < today]            # completed sessions only
                        if len(recent):
                            upd[k] = pd.concat([cur[k][cur[k].index < recent.index[0]], recent])
            left = [k for k in gaps if upd.get(k) is None or upd[k].index[-1].date() < refs[exch(k)]]
            with _daily_lock:
                _daily_mem["data"].update(upd)
                # mostly failed (or no reference): try again later. A few stragglers (suspended or illiquid names with no
                # bar for the last session) don't count, or the whole store is re-checked and re-saved every 10 minutes
                if not refs or len(left) > max(STRAGGLERS, 0.05 * len(gaps)):
                    _sync["retry_at"] = time.time() + 600
                else:
                    _daily_mem["synced"] = today
                _save_store(_daily_mem)
            log.info("daily store: %d topped up to %s, %d still behind", len(gaps) - len(left), refs, len(left))
            release_memory()
            if _daily_mem.get("synced") != today:
                return
        except Exception as e:
            _sync["retry_at"] = time.time() + 600
            log.warning("daily store top-up failed (%s): using stored history, retry in 10 minutes", e)
            return
    _after_sync()


def memory_report() -> str:
    """One log line: the process's resident memory and how full the in-memory caches are (to see what holds memory)."""
    try:
        import os
        rss = int(open("/proc/self/statm").read().split()[1]) * os.sysconf("SC_PAGE_SIZE") / 1e6
    except Exception:
        rss = float("nan")
    try:
        from api import cache
        big = sorted(cache.stats().items(), key=lambda kv: -kv[1])[:8]
    except Exception:
        big = []
    return (f"memory {rss:.0f} MB; intraday past {len(_past_mem)}, today {len(_today_mem)}, daily {len(_daily_mem.get('data', {}))}; "
            f"caches {big}")


def release_memory():
    """After a big job: collect garbage and hand freed heap pages back to the OS (glibc), so the instance's memory
    falls back after the scan instead of staying near the 512 MB limit for the rest of the evening."""
    import gc
    gc.collect()
    try:
        import ctypes
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:                                  # not glibc (e.g. macOS for local runs): nothing to do
        pass


def _after_sync():
    """Fresh daily history: the daily-chart results recompute once (each job runs on its own thread)."""
    try:
        from scanner import bg, entries, futures, swing
        swing._state["force"] = futures._state["force"] = entries._state["force"] = True
        bg._state["force"].update(bg._state["want"])
    except Exception as e:
        log.debug("after sync: %s", e)


def daily(keys: list[str], progress=None) -> dict[str, pd.DataFrame]:
    """key -> daily OHLCV(+OI) up to the last completed session (today's live bar is added by `with_today`)."""
    today = dt.date.today()
    with _daily_lock:
        if not _daily_mem:
            _daily_mem.update(_load_store())
        data = _daily_mem["data"]
        missing = [k for k in dict.fromkeys(keys) if k not in data]
        if missing:                                              # first time we see these instruments
            done = 0
            with pool(8) as ex:
                futs = {ex.submit(_hist_daily, k): k for k in missing}
                for fu in cf.as_completed(futs):
                    k = futs[fu]
                    try:
                        data[k] = fu.result()
                    except Throttled:
                        pass                                     # not stored: fetched again next time
                    except Exception:
                        data[k] = pd.DataFrame(columns=COLS[1:])
                    done += 1
                    if progress and (done % 10 == 0 or done == len(missing)):
                        progress(done, len(missing))
                    if done % 100 == 0:
                        _save_store(_daily_mem)                  # a restart never re-downloads what we have
            _save_store(_daily_mem)
        _ensure_sync(today)                                     # new day: topped up in the background
        out = {k: data[k] for k in keys if k in data}
    from scanner import mcx                                  # MCX: continuous front-month history (like "1!")
    return {k: (mcx.stitch(k, v) if k.startswith("MCX_FO") else v) for k, v in out.items()}


# ---------------- live quotes ----------------
def quotes(keys: list[str]) -> dict[str, dict]:
    """key -> {ltp, open, high, low, volume, prev_close, oi, prev_oi, year_high, year_low, ts} via bulk full quotes."""
    api = upstox_client.MarketQuoteV3Api(client())
    keys = [k for k in dict.fromkeys(keys) if k]
    out: dict[str, dict] = {}

    def one(chunk):
        return _call(api.get_full_market_quote_v3, instrument_key=",".join(chunk)).data or {}

    chunks = [keys[i:i + 400] for i in range(0, len(keys), 400)]
    with cf.ThreadPoolExecutor(4) as ex:
        for data in ex.map(one, chunks):
            for v in data.values():
                v = v.to_dict()
                o = v.get("ohlc") or {}
                out[v["instrument_token"]] = dict(
                    ltp=v.get("last_price"), open=o.get("open"), high=o.get("high"), low=o.get("low"),
                    volume=v.get("volume"), oi=v.get("oi"),
                    # indices have no prev_close_price; last price minus Upstox's net change gives it
                    prev_close=v.get("prev_close_price") or ((v["last_price"] - v["net_change"])
                                                             if v.get("last_price") and v.get("net_change") is not None
                                                             else None),
                    prev_oi=v.get("previous_oi"), year_high=v.get("year_high"), year_low=v.get("year_low"),
                    ts=o.get("ts"))
    return out


def with_today(df: pd.DataFrame, q: dict | None) -> pd.DataFrame:
    """Append (or replace) today's bar from a live quote, so daily analysis is current during the session."""
    if not q or not q.get("ltp") or not q.get("open") or not q.get("ts"):
        return df
    day = pd.Timestamp(dt.datetime.fromtimestamp(q["ts"] / 1000).date())
    if len(df) and df.index[-1].normalize() > day:
        return df
    bar = pd.DataFrame([dict(open=q["open"], high=max(q["high"] or 0, q["ltp"]), low=min(q["low"] or q["ltp"], q["ltp"]),
                             close=q["ltp"], volume=q.get("volume") or 0, oi=q.get("oi") or 0)], index=[day])
    return pd.concat([df[df.index.normalize() < day], bar])


# ---------------- intraday ----------------
# Past sessions never change, so they are downloaded once a day and kept on disk (shared by every app process);
# a refresh only asks for today's candles - 1 API call per instrument instead of 2.
_past_mem: collections.OrderedDict = collections.OrderedDict()   # small LRU: complete days are on disk anyway
_past_lock = threading.Lock()
PAST_MEM_MAX = 60          # was unbounded: every stock's 30 days of candles stayed in memory all day
_today_mem: dict = {}       # (key, minutes) -> (fetched at, today's candles, closed); old entries swept below
TODAY_MEM_AGE = 1800        # an entry nobody refreshed for 30 min is dropped (was kept for the life of the process)
_today_swept = [0.0]


def _past_get(ck):
    with _past_lock:
        hit = _past_mem.get(ck)
        if hit is not None:
            _past_mem.move_to_end(ck)
        return hit


def _past_put(ck, value):
    with _past_lock:
        for old in [k for k in _past_mem if k[0] != ck[0]]:      # yesterday's entries
            del _past_mem[old]
        _past_mem[ck] = value
        _past_mem.move_to_end(ck)
        while len(_past_mem) > PAST_MEM_MAX:
            _past_mem.popitem(last=False)


def _unit(minutes: int):
    return ("hours", 1) if minutes == 60 else ("minutes", minutes)


def _last_session(key: str) -> dt.date | None:
    """Last completed session we know of for `key` (from the daily store), to spot an incomplete intraday download.
    Option and other contracts aren't in the daily store: expect the previous weekday instead (on a holiday the
    download just keeps being retried every 20 minutes)."""
    d = _daily_mem.get("data", {}).get(key)
    if d is not None and len(d):
        return d.index[-1].date()
    return prev_weekday(dt.date.today()) if str(key).startswith(("NSE_FO", "BSE_FO", "MCX_FO")) else None


def prev_weekday(day: dt.date) -> dt.date:
    day -= dt.timedelta(days=1)
    while day.weekday() >= 5:
        day -= dt.timedelta(days=1)
    return day


def _past_intraday(key: str, minutes: int, days: int) -> pd.DataFrame:
    today = dt.date.today()
    ck = (today, key, minutes, days)
    hit = _past_get(ck)
    if hit is not None and (hit[2] or time.time() - hit[0] < 1200):     # incomplete -> retry after 20 min
        return hit[1]
    folder = CACHE / f"intra_{today.isoformat()}"
    f = folder / f"{key.replace('|', '_').replace(' ', '_')}_{minutes}_{days}.pkl"
    if f.exists():
        df = pickle.loads(f.read_bytes())
        complete = True
    else:
        unit, iv = _unit(minutes)
        try:
            r = _call(upstox_client.HistoryV3Api(client()).get_historical_candle_data1, key, unit, iv,
                      today.isoformat(), (today - dt.timedelta(days=days)).isoformat())   # to_date is exclusive for
            # minute candles: "yesterday" would drop yesterday's session; today's candles come from the intraday endpoint
            df = _frame(r.data.candles)
        except ApiException as e:
            if e.status != 400:
                raise
            df = _frame([])
        want = _last_session(key)
        complete = not (want and (df.empty or df.index[-1].date() < want))   # e.g. MCX session not published yet
        if not folder.exists():
            folder.mkdir(parents=True, exist_ok=True)
            for old in CACHE.glob("intra_*"):
                if old != folder:
                    for x in old.glob("*.pkl"):
                        x.unlink(missing_ok=True)
                    old.rmdir()
        if complete:                                     # only complete history is kept for the day
            tmp = f.with_suffix(".tmp")
            tmp.write_bytes(pickle.dumps(df))
            tmp.replace(f)
    _past_put(ck, (time.time(), df, complete))
    return df


PACK = CACHE / "intra_past.pkl"     # {"day", "files": {name: bytes}}: the day's past-candle cache in one file (cachesync)
_packed: dict = {}


def pack_intraday(keys: list[str], minutes: int = 5, days: int = 30):
    """Bundle today's cached past-day candles for `keys` into one file for cachesync, once a day (and again only if
    noticeably more names were cached). A restart the same day then restores it instead of ~220 history downloads."""
    today = dt.date.today().isoformat()
    folder = CACHE / f"intra_{today}"
    names = [f"{k.replace('|', '_').replace(' ', '_')}_{minutes}_{days}.pkl" for k in keys]
    have = [n for n in names if (folder / n).exists()]
    if not have or (_packed.get("day") == today and len(have) <= _packed.get("n", 0) + 10):
        return
    try:
        blob = pickle.dumps(dict(day=today, files={n: (folder / n).read_bytes() for n in have}))
        tmp = PACK.with_suffix(".tmp")
        tmp.write_bytes(blob)
        tmp.replace(PACK)
        del blob
        _packed.update(day=today, n=len(have))
        import cachesync
        cachesync.changed(PACK.name)
    except Exception as e:
        log.warning("pack intraday: %s", e)


def unpack_intraday():
    """On start-up: restore today's past-candle cache from the bundle (if it is today's)."""
    try:
        if not PACK.exists():
            return
        pk = pickle.loads(PACK.read_bytes())
        if pk.get("day") != dt.date.today().isoformat():
            return
        folder = CACHE / f"intra_{pk['day']}"
        folder.mkdir(parents=True, exist_ok=True)
        for n, b in pk["files"].items():
            if not (folder / n).exists():
                (folder / n).write_bytes(b)
        _packed.update(day=pk["day"], n=len(pk["files"]))
        log.info("restored %d intraday histories", len(pk["files"]))
    except Exception as e:
        log.warning("unpack intraday: %s", e)


def intraday(key: str, minutes: int = 5, days: int = 30, ttl: float = 60) -> pd.DataFrame:
    """Minute (1/3/5/15/30) or hourly (60) candles for the last `days` incl. today, with OI for derivatives.
    Past days come from the daily disk cache; today's candles are refreshed at most every `ttl` seconds."""
    past = _past_intraday(key, minutes, days)
    ck = (key, minutes)
    hit = _today_mem.get(ck)
    closed = not market.market_open("MCX" if key.startswith("MCX") else "NSE")
    if hit and (time.time() - hit[0] < ttl or (closed and hit[2])):   # fetched after the close: can't change
        today_df = hit[1]
    else:
        unit, iv = _unit(minutes)
        try:
            today_df = _frame(_call(upstox_client.HistoryV3Api(client()).get_intra_day_candle_data, key, unit, iv)
                              .data.candles)
        except ApiException as e:
            if e.status != 400:
                raise
            today_df = _frame([])
        _today_mem[ck] = (time.time(), today_df, closed)
        if time.time() - _today_swept[0] > 300:                   # at most every 5 min
            _today_swept[0] = time.time()
            for k in [k for k, v in list(_today_mem.items()) if time.time() - v[0] > TODAY_MEM_AGE]:
                _today_mem.pop(k, None)
    if today_df.empty:
        return past
    df = pd.concat([past[past.index < today_df.index[0]], today_df])
    return df[~df.index.duplicated(keep="last")]


def intraday_many(keys: list[str], minutes: int = 5, days: int = 30, ttl: float = 240) -> dict[str, pd.DataFrame]:
    out = {}
    with pool(10) as ex:
        futs = {ex.submit(intraday, k, minutes, days, ttl): k for k in dict.fromkeys(keys)}
        for fu in cf.as_completed(futs):
            try:
                out[futs[fu]] = fu.result()
            except Exception:
                pass
    return out


def resample(df: pd.DataFrame, rule: str) -> pd.DataFrame:
    """Daily -> weekly ('W-FRI') / monthly ('ME'), or intraday -> '15min'/'30min'/'60min'/'300min', anchored at the
    session open: 09:00 for MCX (candles start at 09:00), 09:15 for NSE/BSE - so bars match TradingView."""
    if df.empty:
        return df
    kw = {}
    if rule.endswith("min"):
        mcx_like = bool((df.index.hour == 9).any() and (df.index[df.index.hour == 9].minute < 15).any())
        kw = dict(origin="start_day", offset="9h00min" if mcx_like else "9h15min")
    out = df.resample(rule, **kw).agg(dict(open="first", high="max", low="min", close="last", volume="sum", oi="last"))
    return out.dropna(subset=["open"])
