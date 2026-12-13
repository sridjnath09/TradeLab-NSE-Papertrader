"""AI review of the real Upstox holdings (snapshot from api/upstox_link.py).

Code gathers every fact and computes every number: position, chart (trend, EMAs, RSI, ATR, distance from the 1-year
high, strength vs Nifty), candidate stop levels (3-ATR trailing stop under the 22-day high, the 50 EMA, the nearest
support) and candidate targets (the next resistances, the 1-year high), promoter holding and its change, pledges, the
next results date, NSE announcements and recent news headlines. A plain rules view is computed too.

The LLM (api/llm.py, Groq / Gemini free tier) only chooses: for each holding an action (HOLD / TRAIL / BOOK_PARTIAL /
EXIT / WATCH), a stop and a target picked from the candidates, short reasons and risks, and which headlines or
announcements it relied on. The answer is checked: a level that is not one of the candidates is dropped, citations
must exist, unknown actions become WATCH. It is a second opinion next to the rules view, not a prediction.
"""
from __future__ import annotations

import concurrent.futures as cf
import datetime as dt
import json
import logging
import re
import threading
import time

import pandas as pd

import engine
from api import llm, review, upstox_link
from scanner import data, news, nse, ta

log = logging.getLogger("ai_review")
ACTIONS = {"HOLD": "Hold", "TRAIL": "Hold, trail the stop", "BOOK_PARTIAL": "Book partial profit", "EXIT": "Exit", "WATCH": "Watch closely"}
CHUNK = 6                 # holdings per LLM call (free tiers have small per-minute token budgets)
LEVEL_TOL = 0.005         # an AI level must be within 0.5% of a candidate

SYSTEM = """You review an Indian retail investor's stock holdings and give a second opinion for each one: hold, trail the
stop, book partial profit, exit, or watch closely. A rules engine has already computed every number you see.

Strict rules:
- Use ONLY the facts in the input. Never invent news, results, numbers, prices or events. If something important is
  missing (e.g. no news, NSE data unavailable), say so in "risks".
- "stop" and "target" MUST be copied exactly from that holding's stop_candidates / target_candidates values, or null.
  Never compute new levels. Use null target when the stock is at a new high with nothing above it ("trail instead").
- action is one of: HOLD, TRAIL, BOOK_PARTIAL, EXIT, WATCH. Prefer TRAIL for profitable uptrends, EXIT or WATCH when the
  trend has broken (below the 50 and 200 EMA, under the trailing stop) or when company facts are bad (promoter selling,
  rising pledges, negative news). BOOK_PARTIAL when a big gain sits near strong resistance or results are days away.
- Consider: trend and momentum, strength vs Nifty, the position's P&L and weight, distance to stop and target,
  promoter holding change and pledges, upcoming results (event risk), announcements and headlines.
- "why": 2-3 short reasons; "risks": 1-2 short risks; "news": one sentence on what the news/announcements say, or null.
- "sources": the ids (like "ITC-n2", "ITC-a1") of the headlines/announcements you used; [] if none.
- "confidence": "low", "medium" or "high" - be honest; low when facts conflict or are missing.
- Plain English for a trader, no jargon walls. This is analysis, not financial advice.

Return JSON: {"summary": "<2-3 sentences on the whole set>", "holdings": [{"symbol": "...", "action": "...", "confidence": "...",
"stop": <number|null>, "target": <number|null>, "why": ["..."], "risks": ["..."], "news": "<...>|null", "sources": ["..."]}]}"""


# ---------------- facts ----------------
def _levels(df: pd.DataFrame, ltp: float) -> tuple[dict, dict, dict]:
    d = ta.indicators(df.tail(400))
    r = d.iloc[-1]
    atr = float(r.atr)
    lv = ta.levels(d)
    stops = {}
    chand = float(d.high.tail(22).max() - 3 * atr)
    if chand < ltp:
        stops["trail_3atr"] = round(chand, 2)
    if pd.notna(r.ema50) and r.ema50 < ltp:
        stops["ema50"] = round(float(r.ema50 - 0.25 * atr), 2)
    sup = [s["price"] for s in lv["supports"] if s["price"] < ltp * 0.995]
    if sup:
        stops["support"] = round(float(sup[0] - 0.25 * atr), 2)
    targets = {}
    res = [x["price"] for x in lv["resistances"] if x["price"] > ltp * 1.005]
    for i, p in enumerate(res[:2]):
        targets[f"resistance_{i + 1}"] = round(float(p), 2)
    hi = float(d.high.tail(250).max())
    if hi > ltp * 1.005 and all(abs(hi / v - 1) > 0.01 for v in targets.values()):
        targets["high_1y"] = round(hi, 2)
    chart = dict(atr=round(atr, 2), atr_pct=round(100 * atr / ltp, 2), rsi=round(float(r.rsi), 1), adx=round(float(r.adx), 1),
                 ema20=round(float(r.ema20), 2), ema50=round(float(r.ema50), 2) if pd.notna(r.ema50) else None,
                 ema200=round(float(r.ema200), 2) if pd.notna(r.ema200) else None, supertrend_up=bool(r.st_dir == 1),
                 chg_1m=round(100 * float(d.close.iloc[-1] / d.close.iloc[-22] - 1), 1) if len(d) > 22 else None)
    return stops, targets, chart


def _rules(h: dict, stops: dict) -> dict:
    c = h.get("chart") or {}
    trail = stops.get("trail_3atr")
    if c.get("trend") == "Downtrend" and c.get("above200") is False:
        return dict(view="EXIT", why="Downtrend: below the 50 and 200 EMA")
    if trail is None and c.get("trend") != "Uptrend":
        return dict(view="EXIT", why="Price is under its 3-ATR trailing stop")
    if c.get("trend") == "Uptrend" and (h.get("pnl_pct") or 0) > 0:
        return dict(view="TRAIL", why="Uptrend in profit: hold and trail the stop")
    if c.get("trend") == "Uptrend":
        return dict(view="HOLD", why="Uptrend")
    return dict(view="WATCH", why="Mixed trend")


STOP_WORDS = {"LIMITED", "LTD", "LTD.", "INDUSTRIES", "CORPORATION", "CORP", "COMPANY", "CO", "OF", "THE", "AND", "&"}


def _relevant(items: list[dict], symbol: str, name: str) -> list[dict]:
    """Keep headlines that name the company (Google News search is loose: a bank query returns other banks' news)."""
    words = [w for w in (name or "").upper().split() if w not in STOP_WORDS]
    phrase = " ".join(words[:2]).lower() if words else ""
    sym = re.compile(rf"\b{re.escape(symbol)}\b", re.I)
    return [x for x in items if sym.search(x["title"]) or (phrase and len(phrase) >= 3 and phrase in x["title"].lower())]


def _company(symbol: str, name: str) -> dict:
    sh, pl, ev = nse.shareholding(symbol), nse.pledge(symbol), nse.events(symbol)
    nw = _relevant(news.symbol_news(symbol, name if name and not name.isdigit() else None, n=15), symbol, name or symbol)
    today = dt.date.today()
    nm = ev.get("next_meeting")
    return dict(
        promoter=None if not sh else ({"widely_held": "no promoter group (widely held, professionally run)", "as_of": sh["latest"]["quarter"]}
                                      if all(q["promoter"] == 0 for q in sh["quarters"]) else
                                      dict(pct=sh["latest"]["promoter"], as_of=sh["latest"]["quarter"], change_1q=sh.get("change_1q"), change_1y=sh.get("change_1y"))),
        pledged_pct=pl, next_board_meeting=None if not nm else dict(date=nm["date"], purpose=nm["purpose"], days=(dt.date.fromisoformat(nm["date"]) - today).days),
        announcements=[dict(id=f"{symbol}-a{i + 1}", date=a["date"], category=a["category"], text=a["text"][:140], url=a["url"]) for i, a in enumerate((ev.get("announcements") or [])[:4])],
        news=[dict(id=f"{symbol}-n{i + 1}", date=x["when"].date().isoformat() if x.get("when") else None, source=x["source"], title=x["title"],
                   mood=x["mood"], url=x["link"]) for i, x in enumerate(nw[:5])],
        nse_ok=sh is not None or bool(ev.get("announcements")))


def facts(progress=None) -> dict:
    snap = upstox_link.snapshot()
    if not snap or not snap.get("holdings"):
        raise ValueError("Fetch your Upstox portfolio first.")
    rv = review.holdings_review(snap)
    hs = rv["holdings"]
    keys = [h["key"] for h in hs if h.get("key")]
    hist = data.daily(keys)
    out = []
    with cf.ThreadPoolExecutor(4) as ex:
        comp = {h["symbol"]: ex.submit(_company, h["symbol"], h.get("name") or "") for h in hs}
        for i, h in enumerate(hs):
            df = hist.get(h.get("key"))
            stops, targets, chart = ({}, {}, {})
            if df is not None and len(df) >= 60:
                stops, targets, chart = _levels(df, h["ltp"])
            co = comp[h["symbol"]].result()
            c = h.get("chart") or {}
            out.append(dict(
                symbol=h["symbol"], name=h.get("name") or "", sector=h["sector"], qty=h["qty"], avg=h.get("avg"), ltp=h["ltp"],
                pnl_pct=None if h.get("pnl_pct") is None else round(h["pnl_pct"], 1), weight_pct=round(h["weight"], 1),
                trend=c.get("trend"), above_200ema=c.get("above200"), from_1y_high_pct=None if c.get("from_high") is None else round(c["from_high"], 1),
                vs_nifty_3m_pts=None if c.get("rs") is None else round(c["rs"], 1), swing_rules_met=f"{c.get('swing_pass')}/{c.get('swing_of')}" if c else None,
                chart=chart, stop_candidates=stops, target_candidates=targets, rules=_rules(h, stops), **co))
            if progress:
                progress(i + 1, len(hs))
    return dict(at=dt.datetime.now().isoformat(timespec="seconds"), snapshot_at=snap.get("at"), portfolio=rv["summary"], by_sector=rv["by_sector"][:5], holdings=out)


# ---------------- AI + checks ----------------
def _prompt(chunk: list[dict], port: dict) -> str:
    slim = []
    for f in chunk:
        slim.append({k: v for k, v in f.items() if k not in ("name",)} | dict(
            announcements=[{k: a[k] for k in ("id", "date", "category", "text")} for a in f["announcements"]],
            news=[{k: n[k] for k in ("id", "date", "source", "title")} for n in f["news"]]))
    return json.dumps(dict(today=dt.date.today().isoformat(), portfolio=dict(value=round(port["value"]), pnl_pct=port.get("pnl_pct"),
                                                                               holdings=port["count"], top_weight=port.get("top_weight")),
                           holdings=slim), default=str)


def _snap_level(v, cands: dict) -> tuple[float | None, str | None]:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None, None
    for k, c in cands.items():
        if c and abs(x / c - 1) <= LEVEL_TOL:
            return c, k
    return None, "dropped"


def _check(ai: dict, f: dict) -> dict:
    action = str(ai.get("action") or "").upper().replace(" ", "_")
    flags = []
    if action not in ACTIONS:
        flags.append(f"unknown action “{ai.get('action')}” → WATCH")
        action = "WATCH"
    stop, sk = _snap_level(ai.get("stop"), f["stop_candidates"])
    target, tk = _snap_level(ai.get("target"), f["target_candidates"])
    if sk == "dropped":
        flags.append("AI stop wasn't one of the computed levels: dropped")
    if tk == "dropped":
        flags.append("AI target wasn't one of the computed levels: dropped")
    ids = {x["id"]: x for x in f["announcements"] + f["news"]}
    src = [s for s in (ai.get("sources") or []) if isinstance(s, str)]
    bad = [s for s in src if s not in ids]
    if bad:
        flags.append(f"{len(bad)} citation(s) not in the data: removed")
    conf = str(ai.get("confidence") or "low").lower()
    return dict(symbol=f["symbol"], action=action, action_text=ACTIONS[action], confidence=conf if conf in ("low", "medium", "high") else "low",
                stop=stop, stop_kind=sk if sk != "dropped" else None, target=target, target_kind=tk if tk != "dropped" else None,
                why=[str(x) for x in (ai.get("why") or [])][:3], risks=[str(x) for x in (ai.get("risks") or [])][:2],
                news=ai.get("news") if isinstance(ai.get("news"), str) else None, sources=[ids[s] for s in src if s in ids], flags=flags)


def run(progress=None) -> dict:
    fx = facts(progress)
    hs = fx["holdings"]
    results, summaries, provider, model = {}, [], None, None
    for i in range(0, len(hs), CHUNK):
        chunk = hs[i:i + CHUNK]
        try:
            out, provider, model = llm.complete_json(SYSTEM, _prompt(chunk, fx["portfolio"]))
        except llm.LLMError as e:
            if "429" not in str(e):
                raise
            time.sleep(25)                                          # every key rate-limited: wait out the minute once
            out, provider, model = llm.complete_json(SYSTEM, _prompt(chunk, fx["portfolio"]))
        if out.get("summary"):
            summaries.append(str(out["summary"]))
        by = {str(x.get("symbol", "")).upper(): x for x in out.get("holdings") or [] if isinstance(x, dict)}
        for f in chunk:
            ai = by.get(f["symbol"].upper())
            results[f["symbol"]] = _check(ai, f) if ai else dict(symbol=f["symbol"], action="WATCH", action_text=ACTIONS["WATCH"], confidence="low",
                                                                  stop=None, target=None, why=[], risks=[], news=None, sources=[],
                                                                  flags=["The AI skipped this holding"])
        if i + CHUNK < len(hs):
            time.sleep(2)                                           # stay under free-tier per-minute limits
    items = []
    for f in hs:
        items.append(dict(facts=f, ai=results[f["symbol"]]))
    agree = sum(1 for x in items if _same_side(x["ai"]["action"], x["facts"]["rules"]["view"]))
    res = dict(at=dt.datetime.now().isoformat(timespec="seconds"), provider=provider, model=model, snapshot_at=fx["snapshot_at"],
               summary=" ".join(summaries)[:900], items=items, agree=agree, total=len(items))
    engine.kv_set("ai_review", json.dumps(res, default=str), urgent=False)
    return res


def _same_side(a: str, b: str) -> bool:
    side = lambda x: "out" if x in ("EXIT", "BOOK_PARTIAL") else "in" if x in ("HOLD", "TRAIL") else "watch"
    return side(a) == side(b)


def last() -> dict | None:
    v = engine.kv_get("ai_review")
    return json.loads(v) if v else None


# ---------------- background job ----------------
_job = dict(busy=False, error=None, progress=[0, 0], started=None)


def start() -> dict:
    if _job["busy"]:
        return status()
    if not llm.available():
        raise ValueError("No AI key set. Add GROQ_API_KEY (or GEMINI_API_KEY) to the app's environment.")
    _job.update(busy=True, error=None, progress=[0, 0], started=time.time())

    def work():
        try:
            run(lambda a, b: _job.update(progress=[a, b]))
        except Exception as e:
            log.warning("ai review: %s", e)
            _job["error"] = str(e)
        finally:
            _job["busy"] = False
    threading.Thread(target=work, name="ai-review", daemon=True).start()
    return status()


def status() -> dict:
    return dict(busy=_job["busy"], error=_job["error"], progress=_job["progress"], available=llm.available(), providers=llm.providers(), last=last())
