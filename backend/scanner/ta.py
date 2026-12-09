"""Technical analysis for one instrument on one timeframe: indicators, trend score, support/resistance, setups and a
trade plan (entry, stop-loss, three targets).  Pure functions on an OHLCV DataFrame (oldest -> newest).

Rules are standard textbook definitions, fixed in advance; they describe the chart, they do not predict it.
"""
from __future__ import annotations

import numpy as np
import pandas as pd


# ---------------- indicators ----------------
def _ema(s, n):
    return s.ewm(span=n, adjust=False).mean()


def indicators(df: pd.DataFrame) -> pd.DataFrame:
    d = df[["open", "high", "low", "close", "volume"]].astype(float).copy()
    c, h, l = d.close, d.high, d.low
    for n in (9, 20, 50, 200):
        d[f"ema{n}"] = _ema(c, n) if len(d) >= n else np.nan
    dd = c.diff()
    up = dd.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    dn = (-dd.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    d["rsi"] = 100 - 100 / (1 + up / dn.replace(0, np.nan))
    d["rsi"] = d.rsi.fillna(100)
    d["macd"] = _ema(c, 12) - _ema(c, 26)
    d["macds"] = _ema(d.macd, 9)
    d["macdh"] = d.macd - d.macds
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    d["atr"] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    upm, dnm = h.diff(), -l.diff()
    pdm = pd.Series(np.where((upm > dnm) & (upm > 0), upm, 0.0), index=d.index)
    ndm = pd.Series(np.where((dnm > upm) & (dnm > 0), dnm, 0.0), index=d.index)
    d["pdi"] = 100 * pdm.ewm(alpha=1 / 14, adjust=False).mean() / d.atr
    d["ndi"] = 100 * ndm.ewm(alpha=1 / 14, adjust=False).mean() / d.atr
    d["adx"] = (100 * (d.pdi - d.ndi).abs() / (d.pdi + d.ndi).replace(0, np.nan)).ewm(alpha=1 / 14, adjust=False).mean()
    # Supertrend (10, 3)
    atr10 = tr.ewm(alpha=1 / 10, adjust=False).mean().values
    hl2, cv = ((h + l) / 2).values, c.values
    ub, lb = hl2 + 3 * atr10, hl2 - 3 * atr10
    fub, flb, tr_dir = ub.copy(), lb.copy(), np.ones(len(d), dtype=int)
    for i in range(1, len(d)):
        fub[i] = ub[i] if (ub[i] < fub[i - 1] or cv[i - 1] > fub[i - 1]) else fub[i - 1]
        flb[i] = lb[i] if (lb[i] > flb[i - 1] or cv[i - 1] < flb[i - 1]) else flb[i - 1]
        tr_dir[i] = 1 if cv[i] > fub[i - 1] else (-1 if cv[i] < flb[i - 1] else tr_dir[i - 1])
    d["st_dir"] = tr_dir
    d["st"] = np.where(tr_dir == 1, flb, fub)
    mid, sd = c.rolling(20).mean(), c.rolling(20).std()
    d["bb_up"], d["bb_mid"], d["bb_lo"] = mid + 2 * sd, mid, mid - 2 * sd
    d["bbw"] = (4 * sd / mid)
    d["bbw_pct"] = d.bbw.rolling(120, min_periods=40).rank(pct=True)
    d["vol20"] = d.volume.rolling(20).mean()
    d["hh20"], d["ll20"] = h.rolling(20).max().shift(), l.rolling(20).min().shift()
    d["hh252"], d["ll252"] = h.rolling(252, min_periods=60).max().shift(), l.rolling(252, min_periods=60).min().shift()
    return d


# ---------------- support / resistance ----------------
def _pivots(d: pd.DataFrame, k: int):
    """Indices of swing highs / lows: the extreme of a window of k bars on each side (vectorised)."""
    w = 2 * k + 1
    hmax = d.high.rolling(w, center=True).max().values
    lmin = d.low.rolling(w, center=True).min().values
    hi = np.flatnonzero(d.high.values == hmax).tolist()
    lo = np.flatnonzero(d.low.values == lmin).tolist()
    return hi, lo


RECENT_BARS = 60


def levels(d: pd.DataFrame, lookback: int = 250, k: int = 3) -> dict:
    """Chart support / resistance: swing highs & lows grouped tightly, plus the recent 10- and 20-bar highs / lows and
    the range extremes (52 weeks on a daily chart). Classic floor pivots are returned separately ("pivots") and are
    NOT used as support/resistance.

    Grouping is anchored: a swing point joins a group only if it is within 0.35 x ATR of the group's first point,
    so a level can never drift across a wide price band. A group's level is the median of its points."""
    d = d.tail(lookback)
    n = len(d)
    price, atr = float(d.close.iloc[-1]), float(d.atr.iloc[-1] or 0) or float(d.close.iloc[-1]) * 0.01
    tol = 0.35 * atr
    hi, lo = _pivots(d, k)
    pts = sorted([(float(d.high.iloc[i]), i) for i in hi] + [(float(d.low.iloc[i]), i) for i in lo])
    groups: list[list] = []
    for p, i in pts:
        if groups and p - groups[-1][0][0] <= tol:
            groups[-1].append((p, i))
        else:
            groups.append([(p, i)])
    lv = [dict(price=float(np.median([p for p, _ in g])), touches=len(g), kind="swing",
               recent=max(i for _, i in g) >= n - RECENT_BARS) for g in groups]
    for bars in (10, 20):                                  # latest extremes (not yet confirmed as swing points)
        if n > bars:
            lv.append(dict(price=float(d.high.tail(bars).max()), touches=1, kind=f"{bars}-bar high", recent=True))
            lv.append(dict(price=float(d.low.tail(bars).min()), touches=1, kind=f"{bars}-bar low", recent=True))
    lv.append(dict(price=float(d.high.max()), touches=2, kind="range high", recent=True))
    lv.append(dict(price=float(d.low.min()), touches=2, kind="range low", recent=True))
    # a swing level counts if it was tested twice or formed recently; extremes always count
    lv = [x for x in lv if x["kind"] != "swing" or x["touches"] >= 2 or x["recent"]]
    sup = sorted([x for x in lv if x["price"] < price - 0.1 * atr], key=lambda x: -x["price"])
    res = sorted([x for x in lv if x["price"] > price + 0.1 * atr], key=lambda x: x["price"])

    def rank(x):           # which of two nearby levels to show: recent extreme > range extreme > most-tested swing
        return (x["kind"].endswith(("bar high", "bar low")), x["kind"].startswith("range"), x["touches"])

    def distinct(xs):      # nearest distinct levels; two within 0.3 ATR are one level (the higher-ranked one is shown)
        out = []
        for x in xs:
            twin = next((y for y in out if abs(x["price"] - y["price"]) <= 0.3 * atr), None)
            if twin is None:
                out.append(dict(x))
                continue
            touches = twin["touches"] + (x["touches"] if x["kind"] == "swing" else 0)
            if rank(x) > rank(twin):
                twin.update(x)
            twin["touches"] = touches
        return out[:4]
    prev = d.iloc[-2] if n > 1 else d.iloc[-1]
    P = (prev.high + prev.low + prev.close) / 3
    pivots = {"Pivot": P, "R1": 2 * P - prev.low, "S1": 2 * P - prev.high, "R2": P + prev.high - prev.low,
              "S2": P - (prev.high - prev.low)}
    s_, r_ = distinct(sup), distinct(res)
    return dict(supports=s_, resistances=r_, sup_struct=s_, res_struct=r_, pivots={k_: float(v) for k_, v in pivots.items()},
                price=price, atr=atr)


def key_levels(lv: dict, side: str) -> list[dict]:
    """Levels strong enough for setups and breakout triggers: tested twice, or the 20-bar / range extreme."""
    xs = lv["res_struct"] if side == "res" else lv["sup_struct"]
    return [x for x in xs if x["touches"] >= 2 or x["kind"] in ("20-bar high", "20-bar low", "range high", "range low")]


# ---------------- scoring ----------------
def score(d: pd.DataFrame) -> tuple[int, list[str]]:
    """-100 (strong bearish) .. +100 (strong bullish), with the reasons."""
    r = d.iloc[-1]
    s, why = 0.0, []

    def add(cond_up, cond_dn, pts, up_txt, dn_txt):
        nonlocal s
        if cond_up:
            s += pts; why.append("▲ " + up_txt)
        elif cond_dn:
            s -= pts; why.append("▼ " + dn_txt)
    add(r.close > r.ema20, r.close < r.ema20, 10, "above 20 EMA", "below 20 EMA")
    add(r.ema20 > r.ema50, r.ema20 < r.ema50, 15, "20 EMA > 50 EMA", "20 EMA < 50 EMA")
    if pd.notna(r.ema200):
        add(r.close > r.ema200 and r.ema50 > r.ema200, r.close < r.ema200 and r.ema50 < r.ema200, 15,
            "above 200 EMA (long-term uptrend)", "below 200 EMA (long-term downtrend)")
    add(r.st_dir == 1, r.st_dir == -1, 15, "Supertrend up", "Supertrend down")
    prev_h = d.macdh.iloc[-2] if len(d) > 1 else 0
    add(r.macdh > 0, r.macdh < 0, 10, "MACD above signal", "MACD below signal")
    add(r.macdh > prev_h and r.macdh > 0, r.macdh < prev_h and r.macdh < 0, 5, "MACD momentum rising",
        "MACD momentum falling")
    add(r.rsi >= 60, r.rsi <= 40, 10, f"RSI strong ({r.rsi:.0f})", f"RSI weak ({r.rsi:.0f})")
    if 40 < r.rsi < 60:
        s += 5 if r.rsi >= 50 else -5
    if r.adx >= 20:
        add(r.pdi > r.ndi, r.pdi < r.ndi, 10, f"ADX {r.adx:.0f}: trending up", f"ADX {r.adx:.0f}: trending down")
    else:
        why.append(f"• ADX {r.adx:.0f}: no strong trend")
    rng = (r.hh20 - r.ll20) if pd.notna(r.hh20) else 0
    if rng:
        pos = (r.close - r.ll20) / rng
        add(pos > 0.8, pos < 0.2, 10, "near top of 20-bar range", "near bottom of 20-bar range")
    return int(max(-100, min(100, round(s)))), why


def bias(sc: int) -> str:
    return ("Strong bullish" if sc >= 45 else "Bullish" if sc >= 15 else "Strong bearish" if sc <= -45
            else "Bearish" if sc <= -15 else "Neutral")


# ---------------- setups ----------------
def _divergence(d: pd.DataFrame, bull: bool, k: int = 3, look: int = 40) -> bool:
    t = d.tail(look)
    hi, lo = _pivots(t, k)
    idx = lo if bull else hi
    if len(idx) < 2:
        return False
    a, b = idx[-2], idx[-1]
    if len(t) - 1 - b > 6:          # the second swing must be recent
        return False
    p, rsi = (t.low if bull else t.high).values, t.rsi.values
    return (p[b] < p[a] and rsi[b] > rsi[a] + 2 and rsi[a] < 40) if bull else \
           (p[b] > p[a] and rsi[b] < rsi[a] - 2 and rsi[a] > 60)


def setups(d: pd.DataFrame, lv: dict) -> list[dict]:
    """Pattern tags: name, dir (+1 bull / -1 bear), note."""
    r, p = d.iloc[-1], d.iloc[-2]
    atr = lv["atr"]
    out = []
    body, rng = abs(r.close - r.open), (r.high - r.low) or 1e-9
    upper_close = (r.close - r.low) / rng
    vol_x = r.volume / r.vol20 if r.vol20 else 0
    squeeze = pd.notna(r.bbw_pct) and r.bbw_pct <= 0.25

    if pd.notna(r.hh252) and r.close > r.hh252:
        out.append(dict(name="52W high breakout", dir=1, note=f"closed above the 52-week high {r.hh252:,.2f}"))
    elif pd.notna(r.hh20) and r.close > r.hh20 and upper_close >= 0.6:
        out.append(dict(name="Breakout", dir=1, note=f"closed above the 20-bar high {r.hh20:,.2f}"
                        + (f" on {vol_x:.1f}x volume" if vol_x >= 1.5 else " (volume not confirming)")))
    if pd.notna(r.ll252) and r.close < r.ll252:
        out.append(dict(name="52W low breakdown", dir=-1, note=f"closed below the 52-week low {r.ll252:,.2f}"))
    elif pd.notna(r.ll20) and r.close < r.ll20 and upper_close <= 0.4:
        out.append(dict(name="Breakdown", dir=-1, note=f"closed below the 20-bar low {r.ll20:,.2f}"
                        + (f" on {vol_x:.1f}x volume" if vol_x >= 1.5 else " (volume not confirming)")))

    kr, ks = key_levels(lv, "res"), key_levels(lv, "sup")
    res = kr[0]["price"] if kr else None
    sup = ks[0]["price"] if ks else None
    near = lambda gap: gap <= min(1.0 * atr, 0.03 * r.close)
    if not any(s["dir"] == 1 for s in out) and res and near(res - r.close) and r.close > r.ema50 \
            and r.ema20 >= r.ema50:
        out.append(dict(name="Near breakout", dir=1, note=f"{(res / r.close - 1) * 100:.1f}% below resistance {res:,.2f}"
                        + (" · volatility squeeze" if squeeze else "")))
    if not any(s["dir"] == -1 for s in out) and sup and near(r.close - sup) and r.close < r.ema50 \
            and r.ema20 <= r.ema50:
        out.append(dict(name="Near breakdown", dir=-1, note=f"{(1 - sup / r.close) * 100:.1f}% above support {sup:,.2f}"
                        + (" · volatility squeeze" if squeeze else "")))

    # reversals
    bull_engulf = p.close < p.open and r.close > r.open and r.close >= p.open and r.open <= p.close
    bear_engulf = p.close > p.open and r.close < r.open and r.close <= p.open and r.open >= p.close
    hammer = (min(r.open, r.close) - r.low) >= 2 * body and (r.high - max(r.open, r.close)) <= body and body > 0
    star = (r.high - max(r.open, r.close)) >= 2 * body and (min(r.open, r.close) - r.low) <= body and body > 0
    down_ctx = r.close < r.ema50 or d.rsi.tail(10).min() < 35
    up_ctx = r.close > r.ema50 or d.rsi.tail(10).max() > 65
    at_sup = sup is not None and r.low <= sup + 0.6 * atr
    at_res = res is not None and r.high >= res - 0.6 * atr
    trig = []
    if (bull_engulf or hammer) and at_sup:
        trig.append(("bullish engulfing" if bull_engulf else "hammer") + " at support")
    if _divergence(d, True):
        trig.append("RSI bullish divergence")
    if p.rsi < 30 <= r.rsi and at_sup:
        trig.append("RSI back above 30 at support")
    if down_ctx and trig:
        out.append(dict(name="Bullish reversal", dir=1, note=", ".join(trig)))
    trig = []
    if (bear_engulf or star) and at_res:
        trig.append(("bearish engulfing" if bear_engulf else "shooting star") + " at resistance")
    if _divergence(d, False):
        trig.append("RSI bearish divergence")
    if p.rsi > 70 >= r.rsi and at_res:
        trig.append("RSI back below 70 at resistance")
    if up_ctx and trig:
        out.append(dict(name="Bearish reversal", dir=-1, note=", ".join(trig)))

    # pullbacks inside a trend
    if pd.notna(r.ema200) and r.ema20 > r.ema50 > r.ema200 and min(r.low, p.low) <= r.ema20 * 1.005 \
            and r.close > r.ema20 and r.close > r.open:
        out.append(dict(name="Pullback buy", dir=1, note="uptrend, bounced off the 20 EMA"))
    if pd.notna(r.ema200) and r.ema20 < r.ema50 < r.ema200 and max(r.high, p.high) >= r.ema20 * 0.995 \
            and r.close < r.ema20 and r.close < r.open:
        out.append(dict(name="Rally sell", dir=-1, note="downtrend, rejected at the 20 EMA"))
    if vol_x >= 2:
        out.append(dict(name="Volume surge", dir=1 if r.close > p.close else -1, note=f"{vol_x:.1f}x average volume"))
    if squeeze and not any(s["name"].startswith("Near") for s in out):
        out.append(dict(name="Squeeze", dir=0, note="Bollinger width in its lowest 25% - a big move often follows"))
    return out


# ---------------- trade plan ----------------
def plan(d: pd.DataFrame, lv: dict, direction: int, tags: list[dict]) -> dict:
    """Entry / stop-loss / targets from structure: stop beyond the nearest real level, targets at the next levels
    (filled with 1.5R / 2.5R / 4R where no level exists)."""
    r = d.iloc[-1]
    atr, price = lv["atr"], float(r.close)
    names = {t["name"] for t in tags if t["dir"] == direction}
    if direction > 0:
        res = lv["resistances"]
        if "Near breakout" in names and key_levels(lv, "res"):
            entry, how = key_levels(lv, "res")[0]["price"] + 0.1 * atr, "Buy above (breakout trigger)"
        elif "Pullback buy" in names:
            entry, how = price, "Buy near (pullback)"
        else:
            entry, how = price, "Buy at market"
        sups = [s["price"] for s in lv["supports"] if s["price"] <= entry - 0.8 * atr]
        sl = max(sups[0] - 0.25 * atr, entry - 3 * atr) if sups else entry - 2 * atr
        risk = entry - sl
        cands = [x["price"] for x in res if x["price"] >= entry + 0.8 * risk]
    else:
        sups = lv["supports"]
        if "Near breakdown" in names and key_levels(lv, "sup"):
            entry, how = key_levels(lv, "sup")[0]["price"] - 0.1 * atr, "Sell below (breakdown trigger)"
        elif "Rally sell" in names:
            entry, how = price, "Sell near (rally)"
        else:
            entry, how = price, "Sell at market"
        ress = [x["price"] for x in lv["resistances"] if x["price"] >= entry + 0.8 * atr]
        sl = min(ress[0] + 0.25 * atr, entry + 3 * atr) if ress else entry + 2 * atr
        risk = sl - entry
        cands = [x["price"] for x in sups if x["price"] <= entry - 0.8 * risk]
    tg: list[float] = []
    for m in (1.5, 2.5, 4.0):
        mult = entry + direction * m * risk
        lvl = next((c for c in cands if (direction * (c - (tg[-1] if tg else entry)) >= 0.5 * risk)), None)
        pick = lvl if lvl is not None and abs(lvl - entry) <= abs(mult - entry) * 1.3 else mult
        if tg and direction * (pick - tg[-1]) < 0.5 * risk:
            pick = tg[-1] + direction * max(0.5 * risk, abs(mult - tg[-1]))
        tg.append(pick)
        cands = [c for c in cands if direction * (c - pick) > 0]
    return dict(dir=direction, how=how, entry=entry, sl=sl, risk=risk, risk_pct=100 * risk / entry, targets=tg,
                rr=[abs(t - entry) / risk if risk else 0 for t in tg])


# ---------------- one-call analysis ----------------
def analyze(df: pd.DataFrame, min_bars: int = 30) -> dict | None:
    if df is None or len(df) < min_bars:
        return None
    d = indicators(df.tail(600))
    lv = levels(d)
    sc, why = score(d)
    tags = setups(d, lv)
    tag_dir = sum(t["dir"] for t in tags if t["name"] not in ("Volume surge", "Squeeze"))
    direction = 1 if (sc > 0 if abs(sc) >= 15 or not tag_dir else tag_dir > 0) else -1
    r = d.iloc[-1]
    return dict(score=sc, bias=bias(sc), why=why, setups=tags, levels=lv, plan=plan(d, lv, direction, tags),
                price=float(r.close), chg=float(r.close / d.close.iloc[-2] - 1) * 100 if len(d) > 1 else 0.0,
                rsi=float(r.rsi), adx=float(r.adx), atr_pct=100 * float(r.atr) / float(r.close),
                macdh=float(r.macdh), st_dir=int(r.st_dir), frame=d)
