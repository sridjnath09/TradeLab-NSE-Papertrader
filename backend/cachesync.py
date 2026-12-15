"""Keep the slow-to-rebuild caches across restarts on hosts that wipe their disk (e.g. Render's free plan sleeps and
restarts with an empty disk).

Two cache files are worth keeping: the daily candle store (~2 years for ~540 instruments; rebuilding it costs ~540
Upstox calls and once caused rate-limit errors) and the expired MCX contracts. They are copied to the same Google
Cloud Storage bucket as the paper database (GCS_DB_BUCKET), under web-cache/, restored on start-up and uploaded at
most every UPLOAD_EVERY seconds after they change. Without GCS_DB_BUCKET (local runs) this does nothing.
"""
from __future__ import annotations

import logging
import threading
import time

import market
from scanner.universe import CACHE

NAMES = ("daily_store.pkl", "mcx_contracts.pkl", "fut_hist.pkl", "traps.pkl", "entries.pkl", "swing_hist.pkl", "swing.pkl", "futures.pkl", "oi_snap.pkl", "intra_past.pkl")
PREFIX, UPLOAD_EVERY = "web-cache/", 600
log = logging.getLogger("cachesync")
_dirty: set[str] = set()
_last: dict[str, float] = {}
_thread: threading.Thread | None = None


def enabled() -> bool:
    return bool(market.env_value("GCS_DB_BUCKET"))


def _bucket():
    from google.cloud import storage
    import cloud
    return storage.Client(credentials=cloud.credentials()).bucket(market.env_value("GCS_DB_BUCKET"))


def restore():
    """Download any cache file that isn't on disk yet. Never raises: a missing copy just means a slower first scan."""
    if not enabled():
        return
    CACHE.mkdir(exist_ok=True)
    for name in NAMES:
        f = CACHE / name
        if f.exists():
            continue
        try:
            blob = _bucket().blob(PREFIX + name)
            if blob.exists():
                blob.download_to_filename(str(f))
                log.info("restored %s (%.1f MB)", name, f.stat().st_size / 1e6)
        except Exception as e:
            log.warning("could not restore %s: %s", name, e)


def changed(name: str):
    """Mark a cache file as changed; the uploader copies it within UPLOAD_EVERY seconds."""
    global _thread
    if not enabled():
        return
    _dirty.add(name)
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_loop, name="cache-sync", daemon=True)
        _thread.start()


def _loop():
    while True:
        for name in list(_dirty):
            if time.time() - _last.get(name, 0) < UPLOAD_EVERY:
                continue
            _dirty.discard(name)
            f = CACHE / name
            try:
                if f.exists():
                    _bucket().blob(PREFIX + name).upload_from_filename(str(f))
                    _last[name] = time.time()
            except Exception as e:
                _dirty.add(name)
                log.warning("could not upload %s: %s", name, e)
        time.sleep(30)
