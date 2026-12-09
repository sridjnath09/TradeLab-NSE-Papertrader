"""Catch-up for positions while nobody was watching (hosted app, no background assistant).

When the page is opened after a gap, replay the 1-minute candles since the last check through the normal tick() logic
(open -> low -> high -> close per candle, so a stop and a target in the same candle resolve to the stop: the
cautious assumption). Fills use the replayed price as bid and ask. Square-off is not replayed; the live tick that
follows applies it at the current price.
"""
from __future__ import annotations

import datetime as dt

import pandas as pd
import upstox_client

import engine
import market

GAP_SECONDS = 90


def _last_check() -> dt.datetime | None:
    v = engine.kv_get("last_tick_at")
    return dt.datetime.fromisoformat(v) if v else None


def mark_checked():
    engine.kv_set("last_tick_at", engine.now(), urgent=False)


def run() -> list[str]:
    """Replay missed candles for open positions. Returns the events (exits, trail arming)."""
    positions = engine.open_positions()
    last = _last_check()
    if not positions or (last and (dt.datetime.now() - last).total_seconds() < GAP_SECONDS):
        return []
    events: list[str] = []
    api = upstox_client.HistoryV3Api(market.client())
    candles: dict[str, pd.DataFrame] = {}
    for p in positions:
        since = max(dt.datetime.fromisoformat(p["entry_at"]), last or dt.datetime.min)
        try:
            raw = api.get_intra_day_candle_data(p["instrument_key"], "minutes", "1").data.candles
        except Exception:
            continue
        df = pd.DataFrame(raw, columns=["ts", "open", "high", "low", "close", "volume", "oi"])
        df["ts"] = pd.to_datetime(df["ts"]).dt.tz_convert("Asia/Kolkata").dt.tz_localize(None)
        candles[p["instrument_key"]] = df[df["ts"] > since].sort_values("ts")
    keys = list(candles)
    for ts in sorted({t for df in candles.values() for t in df["ts"]}):
        for field in ("open", "low", "high", "close"):
            quotes = {}
            for k in keys:
                row = candles[k][candles[k]["ts"] == ts]
                if not row.empty:
                    px = float(row.iloc[0][field])
                    quotes[k] = {"ltp": px, "bid": px, "ask": px}
            if quotes:
                events += [f"{ts:%H:%M} {e}" for e in engine.tick(quotes, square_off=False)]
        if not engine.open_positions():
            break
    return events
