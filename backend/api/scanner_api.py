"""Scanner, index focus cards, option-chain analytics, OI change and news (same logic as the Streamlit scanner page).

Scans run in a background thread (scanner/bg.py): the API never waits for one. The first request for a universe starts
a scan and answers {"status": "loading"}; the page asks again a few seconds later.
"""
from __future__ import annotations

import datetime as dt
import html
import math
import time

import numpy as np
import pandas as pd

import market
from api import analysis, instruments as ins, live
from api.cache import ttl_cache
from scanner import bg, data, news, oi, oi_track, scan, ta, universe

SEGMENTS = ("Index", "Stock", "Commodity")
FOCUS = ["NIFTY 50", "SENSEX", "BANK NIFTY"]
OPTION_INDICES = list(universe.SHOWN_INDICES)


def _v(x, nd=2):
    """JSON-safe scalar: numpy -> python, NaN/inf -> None, floats rounded."""
    if x is None:
        return None
    if isinstance(x, (np.integer,)):
        return int(x)
    if isinstance(x, (float, np.floating)):
        x = float(x)
        return None if math.isnan(x) or math.isinf(x) else round(x, nd)
    if isinstance(x, (np.bool_,)):
        return bool(x)
    return x


# ---------------- scan ----------------
ROW_COLS = ["symbol", "name", "segment", "sector", "cap", "fno", "key", "ltp", "chg", "turnover_cr", "score", "direction",
            "D", "W", "H1", "M30", "M15", "M5", "buildup", "fut_chg", "oi_chg", "rs", "rsi", "adx", "atr_pct", "how",
            "entry", "sl", "risk_pct", "t1", "t2", "t3", "rr2", "dist_52wh", "setup_notes"]


def _rows(df: pd.DataFrame) -> list[dict]:
    out = []
    for r in df.to_dict("records"):
        x = {c: _v(r.get(c)) for c in ROW_COLS}
        x["setups"] = list(r.get("setups") or [])
        x["sup_levels"] = [dict(price=_v(p), kind=k, touches=int(t)) for p, k, t in (r.get("sup_levels") or [])]
        x["res_levels"] = [dict(price=_v(p), kind=k, touches=int(t)) for p, k, t in (r.get("res_levels") or [])]
        out.append(x)
    return out


def _job(seg: str, intraday: bool) -> tuple:
    return ((seg,), bool(intraday))


def scan_result(seg: str, intraday: bool = True, force: bool = False) -> pd.DataFrame | None:
    res = bg.request(*_job(seg, intraday), force=force, keep_fresh=True)
    if res is None:
        bg.prefetch(*_job(seg, intraday))
    for other in SEGMENTS:                                  # get the other universes ready in the background
        if other != seg:
            bg.prefetch((other,), intraday)
    return res


def scan_payload(seg: str, intraday: bool = True, force: bool = False) -> dict:
    if seg not in SEGMENTS:
        raise ValueError("Unknown segment")
    res = scan_result(seg, intraday, force)
    st = bg.status()
    meta = dict(busy=st["busy"], error=st["error"], asof=bg.asof(*_job(seg, intraday)) or None,
                api_min=data.LIMIT.used(60), api_30m=data.LIMIT.used(1800),
                throttled_until=data.throttled_until if time.time() < data.throttled_until else None)
    if res is None:
        return dict(status="loading", rows=[], **meta)
    return dict(status="ok", rows=_rows(res), nifty63=_v(res.attrs.get("nifty63")), **meta)


def intraday_fill(seg: str, symbols: list[str], intraday: bool = True) -> dict:
    """5m / 15m / 30m / 1h scores for the rows on screen (≤ 40 names; cached 5 minutes per name)."""
    res = scan_result(seg, intraday)
    if res is None or not symbols:
        return {}
    sub = res[res.symbol.isin(symbols[:40])]
    try:
        sub = scan.fill_intraday(sub, fetch=True)
    except data.Throttled:
        sub = scan.fill_intraday(sub, fetch=False)
    return {r.symbol: dict(M5=_v(r.M5), M15=_v(r.M15), M30=_v(r.M30), H1=_v(r.H1)) for r in sub.itertuples()}


# ---------------- option chain ----------------
def _opt_key(r: dict) -> str:
    """The key the option chain is fetched with: the index/stock, or the commodity's near future on MCX."""
    return r["fut_key"] if r["segment"] == "Commodity" and r.get("fut_key") else r["key"]


@ttl_cache(600)
def option_expiries(key: str) -> list[dt.date]:
    if key.startswith("MCX"):
        root = next((x["underlying_symbol"] for x in universe.master() if x["instrument_key"] == key), None)
        return market.expiries("MCX|" + root) if root else []
    return universe.option_expiries(key)


_fetched: dict = {}                                    # (key, expiry) -> when the cached chain was fetched


@ttl_cache(30)
def _chain(key: str, expiry: dt.date):
    out = oi.chain(key, expiry)
    _fetched[(key, expiry)] = time.time()
    return out


def option_symbols(seg: str) -> list[str]:
    u = ins.uni()
    if seg == "Index":
        have = set(u.symbol)
        return [s for s in OPTION_INDICES if s in have]
    return list(u[(u.segment == seg) & u.fno].symbol)


def _walls(items):
    return [dict(strike=_v(k, 0), oi=_v(v, 0)) for k, v in (items or [])]


def options(symbol: str, expiry: str | None, width: int = 10) -> dict:
    r = ins.row(symbol)
    if not r:
        raise ValueError("Unknown instrument")
    key = _opt_key(r)
    exps = option_expiries(key)[:8]
    if not exps:
        return dict(symbol=symbol, expiries=[], error="No options listed for this instrument.")
    exp = dt.date.fromisoformat(expiry) if expiry and dt.date.fromisoformat(expiry) in exps else exps[0]
    spot, ch = _chain(key, exp)
    an = oi.analytics(spot, ch)
    if not an:
        return dict(symbol=symbol, expiries=[e.isoformat() for e in exps], expiry=exp.isoformat(), error="Empty option chain.")
    chn = an["chain"]
    ai = int((chn.strike - spot).abs().idxmin())
    win = chn.iloc[max(0, ai - width): ai + width + 1]
    rows = []
    for x in win.to_dict("records"):
        row = dict(strike=_v(x["strike"]))
        for s in ("CE", "PE"):
            row[s] = {k: _v(x.get(f"{s}_{k}"), 4 if k in ("gamma",) else 2)
                      for k in ("ltp", "oi", "chg_oi", "iv", "delta", "theta", "gamma", "vega")}
            row[s]["buildup"] = x.get(f"{s}_buildup")
            row[s]["key"] = x.get(f"{s}_key")
        rows.append(row)
    sig = analysis.daily_signal(r["key"])
    direction = sig["plan"]["dir"] if sig.get("plan") else None
    idea = oi.suggest_option(chn, direction, r.get("lot")) if direction else None
    return dict(
        symbol=symbol, key=key, expiries=[e.isoformat() for e in exps], expiry=exp.isoformat(), spot=_v(spot),
        atm=_v(an["atm_strike"]), pcr=_v(an["pcr"]), pcr_vol=_v(an["pcr_vol"]), max_pain=_v(an["max_pain"], 0),
        call_walls=_walls(an.get("call_walls")), put_walls=_walls(an.get("put_walls")), band_pct=_v(an.get("band_pct")),
        call_far=_walls([an["call_far"]])[0] if an.get("call_far") else None,
        put_far=_walls([an["put_far"]])[0] if an.get("put_far") else None,
        call_add_wall=_v(an.get("call_add_wall"), 0), put_add_wall=_v(an.get("put_add_wall"), 0),
        pcr_chg=_v(an["chain"].PE_chg_oi.sum() / an["chain"].CE_chg_oi.sum()) if an["chain"].CE_chg_oi.sum() > 0 else None,
        pcr_note=_pcr_note(an["pcr"]),
        oi_bias=an["oi_bias"], atm_iv=_v(an["atm_iv"]), straddle=_v(an["straddle"]), move_pct=_v(an["move_pct"]),
        rows=rows, futures=futures_oi(r), direction=direction,
        idea=None if not idea else {k: _v(v) for k, v in idea.items() if k != "key"} | {"expiry": exp.isoformat()})


def _pcr_note(p) -> str:
    """Rough reading bands for OI PCR (compare with the symbol's own history; PCR alone is not a signal)."""
    if p is None or not np.isfinite(p):
        return ""
    return ("call-heavy: more call writing, a bearish lean" if p < 0.7 else
            "balanced, slightly call-heavy" if p < 1.0 else
            "put-heavy: more put writing, a bullish lean" if p <= 1.5 else
            "stretched: very put-heavy, often contrarian")


def futures_oi(r: dict) -> list[dict]:
    """Futures build-up over the last 15 minutes, the last hour and today (near-month future)."""
    fk = r.get("fut_key")
    if not fk:
        return []
    out = []
    try:
        f15 = data.resample(data.intraday(fk, 5, 30, ttl=60), "15min")
        for lab, bars in (("15 min", 1), ("1 hour", 4)):
            b = oi.futures_buildup_tf(f15, bars)
            out.append(dict(window=lab, label=b["label"], price_chg=_v(b["price_chg"]), oi_chg=_v(b["oi_chg"])))
    except Exception:
        pass
    fq = data.quotes([fk]).get(fk, {}) if live.markets_open() else _closed_fut_quote(fk)
    pc = (fq["ltp"] / fq["prev_close"] - 1) * 100 if fq.get("ltp") and fq.get("prev_close") else None
    oc = (fq["oi"] / fq["prev_oi"] - 1) * 100 if fq.get("oi") and fq.get("prev_oi") else None
    out.append(dict(window="Today", label=oi.buildup(pc, oc), price_chg=_v(pc), oi_chg=_v(oc)))
    return out


@ttl_cache(900)
def _closed_fut_quote(fk: str) -> dict:
    try:
        return data.quotes([fk]).get(fk, {})
    except Exception:
        return {}


# ---------------- index focus cards ----------------
@ttl_cache(60)
def _focus_chain(key: str):
    exps = universe.option_expiries(key)
    if not exps:
        return None, None
    spot, ch = _chain(key, exps[0])
    an = oi.analytics(spot, ch)
    an.pop("chain", None)
    return exps[0], an


@ttl_cache(600)
def _monthly(key: str):
    a = ta.analyze(data.resample(data.daily([key]).get(key, pd.DataFrame()), "ME"), min_bars=12)
    return a["score"] if a else None


def focus(intraday: bool = True) -> dict:
    res = scan_result("Index", intraday)
    if res is None:
        return dict(status="loading", cards=[])
    cards = []
    for sym in FOCUS:
        rr = res[res.symbol == sym]
        if rr.empty:
            continue
        r = _rows(rr)[0]
        try:
            exp, an = _focus_chain(r["key"])
        except Exception:
            exp, an = None, None
        r["M"] = _v(_monthly(r["key"]))
        r["options"] = None if not an else dict(
            expiry=exp.isoformat(), pcr=_v(an["pcr"]), bias=an["oi_bias"].split(":")[0], bias_text=an["oi_bias"],
            call_walls=_walls(an.get("call_walls")), put_walls=_walls(an.get("put_walls")),
            max_pain=_v(an["max_pain"], 0), move_pct=_v(an["move_pct"]))
        cards.append(r)
    return dict(status="ok", cards=cards)


# ---------------- OI change ----------------
WINDOWS = {"Yesterday": None, "1 hour": 60, "30 min": 30, "15 min": 15, "5 min": 5}


def oi_change(symbol: str, expiry: str | None, window: str = "Yesterday", width: int = 10) -> dict:
    r = ins.row(symbol)
    if not r:
        raise ValueError("Unknown instrument")
    key = _opt_key(r)
    exps = option_expiries(key)[:6]
    if not exps:
        return dict(symbol=symbol, expiries=[], error="No options listed for this instrument.")
    exp = dt.date.fromisoformat(expiry) if expiry and dt.date.fromisoformat(expiry) in exps else exps[0]
    oi_track.watch([key], exp)
    spot, ch = _chain(key, exp)
    as_of = _fetched.get((key, exp), time.time())
    if ch.empty:
        return dict(symbol=symbol, expiries=[e.isoformat() for e in exps], expiry=exp.isoformat(), error="Empty option chain.")
    oi_track.add_snapshot(key, exp, ch)
    base, since, note = None, "yesterday's close", None
    mins = WINDOWS.get(window)
    if mins:
        snaps = oi_track.snapshots(key, exp)
        is_open = market.market_open("MCX" if key.startswith("MCX") else "NSE")
        ref = None if is_open or not snaps else snaps[-1][0]          # closed: the session's last hour, not the last hour
        b = oi_track.base_snapshot(key, exp, mins, ref)
        if b is not None and ref is not None:
            note = f"Market closed: comparing the close with {window} before the last snapshot ({dt.datetime.fromtimestamp(ref):%H:%M})."
        if b is None:
            if not is_open and not snaps:
                note = f"'{window}' compares snapshots taken during today's session; there are none today (market closed). Showing the change since yesterday."
            else:
                first = dt.datetime.fromtimestamp(snaps[0][0]) if snaps else dt.datetime.now()
                note = (f"OI snapshots are taken every 2 minutes; today's start at {first:%H:%M}. '{window}' becomes "
                        f"available about {first + dt.timedelta(minutes=mins):%H:%M}. Showing the change since yesterday meanwhile.")
        else:
            ago = round(((ref or as_of) - b[0]) / 60)
            base, since = b[1], f"{dt.datetime.fromtimestamp(b[0]):%H:%M} ({ago} min ago)"
    chg = oi_track.changes(ch, base)
    sm = oi_track.summary(chg, spot, width)
    ai = int((chg.strike - spot).abs().idxmin())
    w = chg.iloc[max(0, ai - width): ai + width + 1]
    rows = [dict(strike=_v(x["strike"]), CE=dict(oi=_v(x["CE_oi"], 0), doi=_v(x["CE_doi"], 0), dpx=_v(x["CE_dpx"]), act=x["CE_act"]),
                 PE=dict(oi=_v(x["PE_oi"], 0), doi=_v(x["PE_doi"], 0), dpx=_v(x["PE_dpx"]), act=x["PE_act"]))
            for x in w.to_dict("records")]
    tl = oi_track.timeline(key, exp, spot, width)
    timeline = [dict(t=int(pd.Timestamp(x.time).timestamp()),  # IST wall clock, as the charts expect
                      call_oi=_v(x.call_oi, 0), put_oi=_v(x.put_oi, 0),
                     pcr=_v(x.pcr, 3)) for x in tl.itertuples()] if len(tl) else []
    item = lambda xs: [dict(strike=_v(k, 0), oi=_v(v, 0), act=a) for k, v, a in xs]
    return dict(symbol=symbol, expiries=[e.isoformat() for e in exps], expiry=exp.isoformat(), spot=_v(spot),
                atm=_v(chg.strike.iloc[ai]), since=since, note=note, tilt=sm["tilt"],
                put_add=item(sm["put_add"]), call_add=item(sm["call_add"]), call_cut=item(sm["call_cut"]),
                put_cut=item(sm["put_cut"]), totals=dict(pe_add=_v(sm["pe_add"], 0), ce_add=_v(sm["ce_add"], 0),
                                                         pe_cut=_v(sm["pe_cut"], 0), ce_cut=_v(sm["ce_cut"], 0)),
                rows=rows, timeline=timeline, as_of=as_of, window=window if base is not None or not mins else "Yesterday")


# ---------------- news ----------------
@ttl_cache(600)
def news_items(symbol: str | None) -> dict:
    r = ins.row(symbol) if symbol else None
    if r and r["segment"] == "Stock":
        items, scope = news.symbol_news(r["symbol"], r["name"]), "symbol"
    else:
        items, scope = news.market_news(), "market"
    return dict(scope=scope, items=[dict(title=html.unescape(x["title"]), link=x["link"], source=html.unescape(x["source"]), mood=x["mood"],
                                         age=news.age(x["when"])) for x in items])
