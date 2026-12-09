"""Chart data and multi-timeframe analysis for one instrument (same logic as the Streamlit Analyze view)."""
from __future__ import annotations

import math

import numpy as np
import pandas as pd

from api import live
from api.cache import ttl_cache
from scanner import data, scan, ta

TFS = ["1m", "5m", "15m", "30m", "1h", "5h", "D", "W", "M"]
TF_LABEL = {"1m": "1 Min", "5m": "5 Min", "15m": "15 Min", "30m": "30 Min", "1h": "Hourly", "5h": "5 Hours",
            "D": "Daily", "W": "Weekly", "M": "Monthly"}
_RULE = {"5m": None, "15m": "15min", "30m": "30min", "1h": "60min", "5h": "300min"}


def signal(score) -> str:
    if score is None or (isinstance(score, float) and math.isnan(score)):
        return "—"
    return ("Strong Buy" if score >= 45 else "Buy" if score >= 15 else "Strong Sell" if score <= -45
            else "Sell" if score <= -15 else "Neutral")


def _num(x, nd=4):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else round(x, nd)


@ttl_cache(60)
def frame(key: str, tf: str) -> pd.DataFrame:
    if tf in ("D", "W", "M"):
        d = data.daily([key]).get(key, pd.DataFrame())
        d = data.with_today(d, data.quotes([key]).get(key) if live.markets_open() else _closed_quote(key))
        return data.resample(d, "W-FRI") if tf == "W" else data.resample(d, "ME") if tf == "M" else d
    if tf == "1m":
        return data.intraday(key, 1, 3, ttl=30)
    m5 = data.intraday(key, 5, 30, ttl=30)          # one 5-minute series feeds 5m / 15m / 30m / 1h / 5h
    rule = _RULE[tf]
    return m5 if rule is None else data.resample(m5, rule)


@ttl_cache(900)
def _closed_quote(key: str):
    try:
        return data.quotes([key]).get(key)
    except Exception:
        return None


@ttl_cache(60)
def analyze_tf(key: str, tf: str) -> dict | None:
    try:
        return ta.analyze(frame(key, tf), min_bars=12 if tf in ("W", "M", "5h") else 30)
    except data.Throttled:
        raise
    except Exception:
        return None


def _t(ts: pd.Timestamp, daily: bool):
    # intraday: IST wall-clock seconds (the chart shows them as-is, i.e. in IST)
    return ts.strftime("%Y-%m-%d") if daily else int((ts - pd.Timestamp("1970-01-01")) / pd.Timedelta(seconds=1))


def chart_payload(a: dict, tf: str, bars: int = 700) -> dict:
    f = a["frame"].tail(bars)
    daily = tf in ("D", "W", "M")
    t = [_t(x, daily) for x in f.index]
    candles = [dict(time=x, open=_num(o), high=_num(h), low=_num(l), close=_num(c))
               for x, o, h, l, c in zip(t, f.open, f.high, f.low, f.close)]
    vol = [dict(time=x, value=float(v or 0), up=bool(c >= o)) for x, v, c, o in zip(t, f.volume, f.close, f.open)]
    if not any(v["value"] > 0 for v in vol):
        vol = []
    lines = {}
    for col in ("ema20", "ema50", "ema200"):
        if col in f:
            lines[col] = [dict(time=x, value=_num(v)) for x, v in zip(t, f[col]) if pd.notna(v)]
    if "st" in f:
        lines["st"] = [dict(time=x, value=_num(v), dir=int(s)) for x, v, s in zip(t, f["st"], f["st_dir"]) if pd.notna(v)]
    return dict(candles=candles, volume=vol, lines=lines, daily=daily)


def _levels(lv: dict, n: int = 2) -> dict:
    px, band = lv["price"], 6 * lv["atr"]

    def near(xs):
        return [dict(price=_num(x["price"], 2), kind=x["kind"], touches=int(x["touches"]))
                for x in xs if abs(x["price"] - px) <= band][:n]
    return dict(supports=near(lv.get("supports", [])), resistances=near(lv.get("resistances", [])),
                atr=_num(lv["atr"], 2))


def _plan(p: dict) -> dict:
    return dict(dir=int(p["dir"]), how=p["how"], entry=_num(p["entry"], 2), sl=_num(p["sl"], 2),
                risk_pct=_num(p["risk_pct"], 2), targets=[_num(x, 2) for x in p["targets"]],
                rr=[_num(x, 2) for x in p["rr"]])


def summary(a: dict | None) -> dict | None:
    if not a:
        return None
    return dict(score=int(a["score"]), signal=signal(a["score"]), why=a["why"], price=_num(a["price"], 2),
                chg=_num(a["chg"], 2), rsi=_num(a["rsi"], 1), adx=_num(a["adx"], 1), atr_pct=_num(a["atr_pct"], 2),
                st_dir=int(a["st_dir"]), setups=[dict(name=t["name"], dir=int(t["dir"]), note=t["note"])
                                                 for t in a["setups"]],
                levels=_levels(a["levels"]), plan=_plan(a["plan"]))


def analyze(key: str, tf: str) -> dict:
    """Everything the chart screen needs: candles + overlays for `tf`, its analysis, and the signal on every timeframe."""
    scores, throttled = {}, None
    for t in TFS:
        try:
            a = analyze_tf(key, t)
        except data.Throttled as e:
            throttled = str(e)
            break
        scores[t] = dict(score=int(a["score"]) if a else None, signal=signal(a["score"]) if a else "—")
    a = None
    try:
        a = analyze_tf(key, tf)
    except data.Throttled as e:
        throttled = str(e)
    return dict(tf=tf, scores=scores, analysis=summary(a), chart=chart_payload(a, tf) if a else None,
                throttled=throttled)


@ttl_cache(300)
def daily_signal(key: str) -> dict:
    try:
        a = analyze_tf(key, "D")
    except data.Throttled:
        a = None
    s = summary(a)
    return dict(D=s["score"] if s else None, plan=s["plan"] if s else None, levels=s["levels"] if s else None)


def intraday_scores(keys: list[str]) -> dict:
    """key -> {"1h": score, "15m": score} from 5-minute candles (cached 5 minutes)."""
    if not data.LIMIT.budget_ok():
        return {}
    try:
        sc = scan.tf_scores(keys)
    except data.Throttled:
        return {}
    return {k: {t: (None if v is None or (isinstance(v, float) and np.isnan(v)) else int(v)) for t, v in d.items()}
            for k, d in sc.items()}
