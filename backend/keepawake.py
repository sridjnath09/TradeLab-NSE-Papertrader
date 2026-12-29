"""Keep the free Render instance awake while the markets are open.

Render's free plan stops a web service after 15 minutes without inbound requests, which also stops the background
scans, the OI snapshots and the paper engine. During the trading window this thread asks the app's own public URL
for /api/health every PING_EVERY seconds; that request comes back in through Render's router, so it counts as
traffic. Outside the window nothing is sent and the instance can sleep, which keeps it well inside the free plan's
750 instance hours a month. Waking it in the morning needs a request from outside: .github/workflows/wake.yml.

Only runs on Render (RENDER_EXTERNAL_URL is set there); local runs do nothing.
"""
from __future__ import annotations

import datetime as dt
import logging
import os
import threading
import time
import urllib.request

WINDOW = (dt.time(8, 40), dt.time(23, 45))   # weekdays, IST (TZ=Asia/Kolkata): NSE 09:15-15:30 and MCX to 23:30
PING_EVERY = 600                             # 10 min, under Render's 15-minute idle limit
log = logging.getLogger("keepawake")
_thread: threading.Thread | None = None


def in_window(now: dt.datetime) -> bool:
    return now.weekday() < 5 and WINDOW[0] <= now.time() <= WINDOW[1]


def _loop(url: str):
    while True:
        try:                                         # every 10 min: what holds memory (Render logs)
            from scanner import data
            log.info(data.memory_report())
        except Exception:
            pass
        if in_window(dt.datetime.now()):
            try:
                with urllib.request.urlopen(url, timeout=20) as r:
                    r.read()
            except Exception as e:                  # a missed ping is harmless; the next one follows
                log.debug("keep-awake ping: %s", e)
        time.sleep(PING_EVERY)


def start():
    global _thread
    base = os.environ.get("RENDER_EXTERNAL_URL", "").rstrip("/")
    if not base or (_thread is not None and _thread.is_alive()):
        return
    _thread = threading.Thread(target=_loop, args=(base + "/api/health",), name="keep-awake", daemon=True)
    _thread.start()
