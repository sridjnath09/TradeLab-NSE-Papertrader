"""Tiny thread-safe time-based cache for expensive lookups (instrument lists, analyses, margins)."""
from __future__ import annotations

import functools
import threading
import time


def ttl_cache(seconds: float, maxsize: int = 512):
    def deco(fn):
        store: dict = {}
        lock = threading.Lock()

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
                store[k] = (time.time(), v)
                if len(store) > maxsize:
                    for old in sorted(store, key=lambda x: store[x][0])[: len(store) - maxsize]:
                        store.pop(old, None)
            return v

        wrap.cache_clear = store.clear
        return wrap
    return deco
