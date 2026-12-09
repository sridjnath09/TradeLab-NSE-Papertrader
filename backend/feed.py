"""
Live tick feed over the Upstox WebSocket (Market Data Feed V3, read-only).

Keeps the latest LTP / best bid / best ask per instrument in memory and, optionally,
appends every tick to data/ticks/YYYY-MM-DD.csv for later research (e.g. scalping).
"""
from __future__ import annotations

import csv
import datetime as dt
import pathlib
import threading
import time

import upstox_client

import market

TICK_DIR = pathlib.Path(__file__).resolve().parent / "data" / "ticks"


class LiveFeed:
    def __init__(self, record: bool = True):
        self.quotes: dict[str, dict] = {}
        self.keys: set[str] = set()
        self.connected = False
        self.last_msg = 0.0
        self.record = record
        self._lock = threading.Lock()
        self._buf: list[list] = []
        self._streamer = None

    # ---------- connection ----------
    def start(self, keys: list[str]):
        self.keys = set(keys)
        s = upstox_client.MarketDataStreamerV3(market.client(), list(self.keys), "full")
        s.auto_reconnect(True, 5, 100)
        s.on("open", self._on_open)
        s.on("message", self._on_message)
        s.on("error", lambda e: setattr(self, "connected", False))
        s.on("close", lambda *a: setattr(self, "connected", False))
        self._streamer = s
        threading.Thread(target=s.connect, daemon=True, name="upstox-feed").start()

    def _on_open(self):
        self.connected = True
        # re-subscribe anything added while disconnected
        if self.keys:
            try:
                self._streamer.subscribe(list(self.keys), "full")
            except Exception:
                pass

    def watch(self, keys: list[str]):
        new = [k for k in keys if k and k not in self.keys]
        if not new:
            return
        self.keys.update(new)
        if self.connected:
            try:
                self._streamer.subscribe(new, "full")
            except Exception:
                pass

    def stop(self):
        self.flush()
        try:
            self._streamer.disconnect()
        except Exception:
            pass

    # ---------- data ----------
    def _on_message(self, msg: dict):
        self.last_msg = time.time()
        now = dt.datetime.now().isoformat(timespec="milliseconds")
        for key, f in (msg.get("feeds") or {}).items():
            ff = f.get("fullFeed") or {}
            body = ff.get("marketFF") or ff.get("indexFF") or {}
            ltpc = body.get("ltpc") or f.get("ltpc") or {}
            ltp = ltpc.get("ltp")
            if ltp is None:
                continue
            levels = (body.get("marketLevel") or {}).get("bidAskQuote") or []
            bid = levels[0].get("bidP") if levels else None
            ask = levels[0].get("askP") if levels else None
            with self._lock:
                self.quotes[key] = {"ltp": ltp, "bid": bid or None, "ask": ask or None, "ts": self.last_msg,
                                    "prev_close": ltpc.get("cp") or None, "oi": body.get("oi")}
                if self.record:
                    self._buf.append([now, key, ltp, bid, ask, ltpc.get("ltq")])
        if len(self._buf) >= 500:
            self.flush()

    def flush(self):
        with self._lock:
            rows, self._buf = self._buf, []
        if not rows:
            return
        TICK_DIR.mkdir(parents=True, exist_ok=True)
        path = TICK_DIR / f"{dt.date.today().isoformat()}.csv"
        new = not path.exists()
        with path.open("a", newline="") as fh:
            w = csv.writer(fh)
            if new:
                w.writerow(["ts", "instrument_key", "ltp", "bid", "ask", "ltq"])
            w.writerows(rows)

    def snapshot(self, keys: list[str], max_age: float = 15.0) -> tuple[dict, list[str]]:
        """(fresh quotes, keys that are missing or stale)."""
        now, out, stale = time.time(), {}, []
        with self._lock:
            for k in keys:
                q = self.quotes.get(k)
                if q and now - q["ts"] <= max_age:
                    out[k] = q
                else:
                    stale.append(k)
        return out, stale
