"""Scan the whole universe on daily + weekly candles, add live futures OI build-up and relative strength, rank, and
(optionally) confirm the shortlist intraday: one 5-minute download per name, resampled to 15m / 30m / 1h.

Composite score (-100..+100, rarely saturates so the ranking separates names):
  trend   0.65 x (0.6 x daily score + 0.4 x weekly score)   (with intraday: 0.45 D + 0.25 W + 0.20 1h + 0.10 15m)
  setups  +/-6 per setup in the same direction (volume surge 3), capped at +/-12
  OI      long build-up +8, short covering +4, long unwinding -4, short build-up -8 (near-month futures, today)
  RS      (63-day return - Nifty's 63-day return) / 2, capped at +/-15 (continuous: also breaks ties)
"""
from __future__ import annotations

import time

import numpy as np
import pandas as pd

from scanner import data, oi, ta
from scanner.universe import build

NIFTY = "NSE_INDEX|Nifty 50"
SETUP_PTS = {"Volume surge": 3, "Squeeze": 0}
TREND_W = 0.65


def _setup_bonus(tags, direction_filter=None):
    b = sum(t["dir"] * SETUP_PTS.get(t["name"], 6) for t in tags)
    return float(np.clip(b, -12, 12))


def _oi_bonus(label):
    return {"Long build-up": 8, "Short covering": 4, "Long unwinding": -4, "Short build-up": -8}.get(label, 0)


def run(segments: tuple[str, ...] = ("Index", "Stock", "Commodity"), progress=None) -> pd.DataFrame:
    uni = build()
    uni = uni[uni.segment.isin(segments)].reset_index(drop=True)
    hist = data.daily(list(uni.key) + [NIFTY], progress=progress)
    fut = [k for k in uni[uni.segment != "Stock"].fut_key.dropna()]   # no stock futures: their F&O data is fetched
    q = data.quotes(list(uni.key) + fut + [NIFTY])                     # only when a stock's F&O tools are opened
    nifty = data.with_today(hist.get(NIFTY, pd.DataFrame()), q.get(NIFTY))
    n63 = float(nifty.close.iloc[-1] / nifty.close.iloc[-64] - 1) * 100 if len(nifty) > 64 else 0.0
    rows = []
    for u in uni.itertuples():
        df = data.with_today(hist.get(u.key, pd.DataFrame()), q.get(u.key))
        if len(df) < 40:
            continue
        aD = ta.analyze(df)
        aW = ta.analyze(data.resample(df, "W-FRI"), min_bars=12)
        if not aD:
            continue
        fq = q.get(u.fut_key) if isinstance(u.fut_key, str) and u.segment != "Stock" else None
        pchg = oic = None
        if fq and fq.get("prev_close") and fq.get("prev_oi"):
            pchg = (fq["ltp"] / fq["prev_close"] - 1) * 100
            oic = (fq["oi"] / fq["prev_oi"] - 1) * 100
        bl = oi.buildup(pchg, oic, oi_min=0.5)
        r63 = float(df.close.iloc[-1] / df.close.iloc[-64] - 1) * 100 if len(df) > 64 else np.nan
        rs = r63 - n63 if pd.notna(r63) else 0.0
        trend = 0.6 * aD["score"] + 0.4 * (aW["score"] if aW else aD["score"])
        comp = float(np.clip(TREND_W * trend + _setup_bonus(aD["setups"]) + _oi_bonus(bl) + np.clip(rs, -30, 30) / 2,
                             -100, 100))
        direction = 1 if comp >= 0 else -1
        p = aD["plan"] if aD["plan"]["dir"] == direction else ta.plan(aD["frame"], aD["levels"], direction, aD["setups"])
        last = aD["frame"].iloc[-1]
        turnover = float((df.close * df.volume).tail(20).mean() / 1e7) if u.segment == "Stock" else np.nan
        rows.append(dict(
            symbol=u.symbol, name=u.name, segment=u.segment, sector=u.sector, cap=u.cap, fno=bool(u.fno), key=u.key,
            fut_key=u.fut_key, lot=u.lot, ltp=aD["price"], chg=aD["chg"], turnover_cr=turnover,
            D=aD["score"], D_bias=aD["bias"], W=aW["score"] if aW else np.nan, W_bias=aW["bias"] if aW else "—",
            H1=np.nan, M30=np.nan, M15=np.nan, M5=np.nan, setups=[t["name"] for t in aD["setups"]],
            setup_notes="; ".join(f"{t['name']}: {t['note']}" for t in aD["setups"]),
            buildup=bl, fut_chg=pchg, oi_chg=oic, rs=rs, r63=r63, rsi=aD["rsi"], adx=aD["adx"], atr_pct=aD["atr_pct"],
            above50=bool(last.close > last.ema50), dist_52wh=float(df.close.iloc[-1] / df.high.tail(252).max() - 1) * 100,
            score=comp, direction=direction, how=p["how"], entry=p["entry"], sl=p["sl"], risk_pct=p["risk_pct"],
            t1=p["targets"][0], t2=p["targets"][1], t3=p["targets"][2], rr2=p["rr"][1],
            support=aD["levels"]["supports"][0]["price"] if aD["levels"]["supports"] else np.nan,
            resistance=aD["levels"]["resistances"][0]["price"] if aD["levels"]["resistances"] else np.nan,
            sup_levels=[(x["price"], x["kind"], x["touches"]) for x in aD["levels"]["supports"][:2]],
            res_levels=[(x["price"], x["kind"], x["touches"]) for x in aD["levels"]["resistances"][:2]],
        ))
    out = pd.DataFrame(rows)
    out.attrs["nifty63"] = n63
    return out


INTRADAY = {"5m": None, "15m": "15min", "30m": "30min", "1h": "60min"}      # label -> resample rule from 5-minute bars
COL = {"5m": "M5", "15m": "M15", "30m": "M30", "1h": "H1"}
_tf_cache: dict[str, tuple[float, dict]] = {}


def tf_scores(keys: list[str], ttl: float = 300) -> dict[str, dict]:
    """key -> {"5m": score, "15m": ..., "30m": ..., "1h": ...} from 30 days of 5-minute candles (past days cached on
    disk for the day, today's candles refreshed every `ttl` seconds: ~1 API call per key per refresh)."""
    now = time.time()
    need = [k for k in dict.fromkeys(keys) if k not in _tf_cache or now - _tf_cache[k][0] > ttl]
    if need:
        bars = data.intraday_many(need, 5, 30, ttl)
        for k in need:
            if k not in bars:                 # failed / rate-limited: don't cache, retry next time
                continue
            m5, out = bars[k], {}
            if len(m5) >= 40:
                for lab, rule in INTRADAY.items():
                    a = ta.analyze(m5 if rule is None else data.resample(m5, rule), min_bars=20)
                    out[lab] = a["score"] if a else np.nan
            _tf_cache[k] = (now, out)
    return {k: _tf_cache[k][1] for k in keys if k in _tf_cache}


def fill_intraday(df: pd.DataFrame, fetch: bool = True) -> pd.DataFrame:
    """Add 5m/15m/30m/1h scores to rows that don't have them yet (fetch=False: only from what is already cached).
    Does not change the ranking."""
    miss = df[df.M5.isna()] if "M5" in df else df
    if miss.empty:
        return df
    fetch = fetch and data.LIMIT.budget_ok()          # running hot: show what is cached, fetch later
    sc = tf_scores(list(miss.key)) if fetch else {k: _tf_cache[k][1] for k in miss.key if k in _tf_cache}
    df = df.copy()
    for i, r in miss.iterrows():
        for lab, col in COL.items():
            df.at[i, col] = sc.get(r.key, {}).get(lab, np.nan)
    return df


def confirm_intraday(df: pd.DataFrame, n: int = 25, min_turnover: float = 10.0) -> pd.DataFrame:
    """Score the top n bullish and top n bearish names on 5m/15m/30m/1h and blend 1h and 15m into their ranking."""
    if df.empty:
        return df
    liquid = df[(df.segment != "Stock") | (df.turnover_cr >= min_turnover)]
    pick = pd.concat([liquid.nlargest(n, "score"), liquid.nsmallest(n, "score")])
    sc = tf_scores(list(pick.key))
    df = df.copy()
    for i, r in pick.iterrows():
        x = sc.get(r.key) or {}
        for lab, col in COL.items():
            df.at[i, col] = x.get(lab, np.nan)
        if pd.isna(x.get("1h")) or pd.isna(x.get("15m")):
            continue
        w = r.W if pd.notna(r.W) else r.D
        base = 0.6 * r.D + 0.4 * w
        new = 0.45 * r.D + 0.25 * w + 0.20 * x["1h"] + 0.10 * x["15m"]
        df.at[i, "score"] = float(np.clip(r.score + TREND_W * (new - base), -100, 100))
    return df
