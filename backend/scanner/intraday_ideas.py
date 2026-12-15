"""Intraday top ideas for F&O stocks: today's direction and strength, from the 5-minute candles the Fresh entries
intraday scan already downloads (no extra API calls). Computed inside that scan, every few minutes in market hours.

Score (-100..+100; + = long idea, - = short idea):
  trend     0.55 x (0.45 x 15m score + 0.35 x 1h score + 0.20 x 5m score)   (ta.score: EMAs, Supertrend, MACD, RSI, ADX)
  VWAP      +/-10: price above / below today's VWAP
  opening   +/-8: price beyond the first 15 minutes' high / low (opening-range breakout)
  daily     +/-8: the daily chart's direction (price vs 20 EMA with Supertrend)
  volume    up to +/-8 in the score's direction when today's volume so far runs above normal for this time of day
Plan: from the 15-minute chart's levels (entry, stop, targets) in the score's direction; intraday, exit by the close.
This ranking is a description of today's chart, fixed in advance; it has not been backtested.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from scanner import ta

W15, W1H, W5 = 0.45, 0.35, 0.20
TREND_W, VWAP_PTS, ORB_PTS, HTF_PTS, VOL_PTS = 0.55, 10, 8, 8, 8
OR_BARS = 3                                   # first 15 minutes (three 5-minute bars)
RVOL_DAYS = 10


def _today(m5: pd.DataFrame) -> pd.DataFrame:
    last = m5.index[-1].normalize()
    return m5[m5.index >= last]


def _rvol(m5: pd.DataFrame, today: pd.DataFrame) -> float | None:
    """Today's volume so far vs the average of the previous sessions over the same number of bars."""
    k = len(today)
    if not k:
        return None
    past = m5[m5.index < today.index[0]]
    sums = [g.volume.iloc[:k].sum() for _, g in past.groupby(past.index.normalize())][-RVOL_DAYS:]
    sums = [s for s in sums if s > 0]
    return float(today.volume.sum() / np.mean(sums)) if sums else None


def idea(u, m5: pd.DataFrame, frames: dict, htf: int, ltp: float | None, prev_close: float | None) -> dict | None:
    """frames: "15m" / "1h" -> ta.indicators frame (live bar included). None when there isn't enough data."""
    d15, d1h = frames.get("15m"), frames.get("1h")
    if d15 is None or d1h is None or len(d15) < 60 or len(m5) < 100:
        return None
    d5 = ta.indicators(m5.tail(400))
    s15, why = ta.score(d15)
    s1h, s5 = ta.score(d1h)[0], ta.score(d5)[0]
    today = _today(m5)
    price = float(ltp or m5.close.iloc[-1])
    tp = (today.high + today.low + today.close) / 3
    vwap = float((tp * today.volume).sum() / today.volume.sum()) if today.volume.sum() > 0 else None
    orh = orl = None
    orb = "forming"
    if len(today) > OR_BARS:
        orh, orl = float(today.high.iloc[:OR_BARS].max()), float(today.low.iloc[:OR_BARS].min())
        orb = "above" if price > orh else "below" if price < orl else "inside"
    rvol = _rvol(m5, today)
    trend = W15 * s15 + W1H * s1h + W5 * s5
    pts = dict(trend=TREND_W * trend,
               vwap=0 if vwap is None else VWAP_PTS * (1 if price > vwap else -1),
               orb=ORB_PTS if orb == "above" else -ORB_PTS if orb == "below" else 0,
               daily=HTF_PTS * htf)
    pre = sum(pts.values())
    pts["volume"] = float(np.sign(pre) * min(VOL_PTS, max(0.0, 8 * (rvol - 1)))) if rvol else 0.0
    sc = float(np.clip(sum(pts.values()), -100, 100))
    direction = 1 if sc >= 0 else -1
    lv = ta.levels(d15)
    p = ta.plan(d15, lv, direction, [])
    tags = []
    if vwap is not None:
        tags.append("Above VWAP" if price > vwap else "Below VWAP")
    if orb in ("above", "below"):
        tags.append("Opening-range breakout" if orb == "above" else "Opening-range breakdown")
    if rvol and rvol >= 1.5:
        tags.append(f"Volume {rvol:.1f}× normal")
    r15 = d15.iloc[-1]
    return dict(symbol=u.symbol, key=u.key, score=round(sc, 1), parts={k: round(v, 1) for k, v in pts.items()},
                M5=float(s5), M15=float(s15), M30=float(ta.score(frames["30m"])[0]) if frames.get("30m") is not None else None,
                H1=float(s1h), htf=htf, ltp=price,
                chg=100 * (price / prev_close - 1) if prev_close else None,
                vwap=vwap, vwap_dist=100 * (price / vwap - 1) if vwap else None, orh=orh, orl=orl, orb=orb, rvol=rvol,
                tags=tags, why=why[:4], rsi=float(r15.rsi), adx=float(r15.adx),
                how=p["how"], entry=p["entry"], sl=p["sl"], risk_pct=p["risk_pct"], t1=p["targets"][0], t2=p["targets"][1],
                t3=p["targets"][2], rr2=p["rr"][1], session=str(today.index[0].date()))
