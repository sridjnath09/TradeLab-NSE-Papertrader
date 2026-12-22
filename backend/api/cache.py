"""Tiny thread-safe time-based cache for expensive lookups (instrument lists, analyses, margins)."""
from __future__ import annotations

import functools
import threading
import time

_registry: dict = {}               # "module.function" -> its store, for stats() (memory logging)


def _sweep(store: dict, max_age: float, now: float):
    """Drop entries older than max_age. Before, expired entries stayed until the cache was full (512 / 128 entries),
    so every chain, candle set and analysis seen during the day was kept in memory into the evening."""
    for k in [k for k, (t, _) in store.items() if now - t >= max_age]:
        store.pop(k, None)


def stats() -> dict:
    return {name: len(store) for name, store in _registry.items() if store}


def ttl_cache(seconds: float, maxsize: int = 512):
    def deco(fn):
        store: dict = {}
        lock = threading.Lock()
        _registry[f"{fn.__module__}.{fn.__qualname__}"] = store

        @functools.wraps(fn)
        def wrap(*a, **kw):
            k = (a, tuple(sorted(kw.items())))
            now = time.time()
            with lock:
                hit = store.get(k)
            if hit and now - hit[0] < seconds:
                return hit[1]
            v = fn(*a, **kw)
            with lock:
                _sweep(store, seconds, time.time())
                store[k] = (time.time(), v)
                if len(store) > maxsize:
                    for old in sorted(store, key=lambda x: store[x][0])[: len(store) - maxsize]:
                        store.pop(old, None)
            return v

        wrap.cache_clear = store.clear
        return wrap
    return deco


def swr_cache(fresh: float, stale: float, maxsize: int = 128):
    """Stale-while-revalidate: a result younger than `fresh` is returned as is; one up to `stale` old is returned at
    once while a single background thread refreshes it; anything older (or missing) is computed in the caller."""
    def deco(fn):
        store: dict = {}
        busy: set = set()
        lock = threading.Lock()
        _registry[f"{fn.__module__}.{fn.__qualname__}"] = store

        def refresh(k, a, kw):
            try:
                v = fn(*a, **kw)
                with lock:
                    store[k] = (time.time(), v)
            except Exception:
                pass                                                  # keep serving the old value; next call retries
            finally:
                with lock:
                    busy.discard(k)

        @functools.wraps(fn)
        def wrap(*a, **kw):
            k = (a, tuple(sorted(kw.items())))
            now = time.time()
            with lock:
                hit = store.get(k)
                if hit and now - hit[0] < stale:
                    if now - hit[0] >= fresh and k not in busy:
                        busy.add(k)
                        threading.Thread(target=refresh, args=(k, a, kw), daemon=True).start()
                    return hit[1]
            v = fn(*a, **kw)
            with lock:
                _sweep(store, stale, time.time())
                store[k] = (time.time(), v)
                if len(store) > maxsize:
                    for old in sorted(store, key=lambda x: store[x][0])[: len(store) - maxsize]:
                        store.pop(old, None)
            return v

        def refresh_now(*a, _extra: dict | None = None, **kw):
            """Recompute now and store it under the normal key (for callers that know new data exists, e.g. a minute
            candle just closed). `_extra` kwargs reach the function but not the cache key."""
            k = (a, tuple(sorted(kw.items())))
            v = fn(*a, **kw, **(_extra or {}))
            with lock:
                store[k] = (time.time(), v)
            return v

        wrap.cache_clear = store.clear
        wrap.refresh_now = refresh_now
        return wrap
    return deco
