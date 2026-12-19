"""Confirmation checks for the stock futures picks: F&O ban, upcoming board meetings, recent news and the futures OI read.

Only two checks remove a pick, both risk rules rather than signals: the stock is in the F&O ban for the next session (no new
positions allowed), or its financial results fall inside the holding window (an overnight gap past the stop). OI and news
are shown for judgement only: in the Dec 2026 10-year test, filtering momentum picks on OI did not help, and news cannot be
backtested. Every source can fail; a failed source shows as "couldn't check" and never removes a pick."""
from __future__ import annotations

import datetime as dt
import logging
import threading
import time

import requests

from scanner import news

log = logging.getLogger("futures_checks")
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9"}
BAN_URL = "https://nsearchives.nseindia.com/content/fo/fo_secban.csv"
EVENTS_URL = "https://www.nseindia.com/api/event-calendar?index=equities"
HOLD_DAYS = 16                    # calendar days: up to 2 sessions to fill + 10 sessions held
NEWS_DAYS = 7
_cache: dict[str, tuple[float, object]] = {}
_lock = threading.Lock()


def _cached(name: str, ttl: float, fetch):
    """fetch() result for ttl seconds; on failure the last good copy (if any), retried after a minute."""
    with _lock:
        hit = _cache.get(name)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
    try:
        val = fetch()
    except Exception as e:
        log.info("%s: %s", name, e)
        val = hit[1] if hit else None
        with _lock:
            _cache[name] = (time.time() - ttl + 60, val)
        return val
    with _lock:
        _cache[name] = (time.time(), val)
    return val


def _fetch_ban() -> dict:
    r = requests.get(BAN_URL, headers=UA, timeout=15)
    r.raise_for_status()
    lines = [x.strip() for x in r.text.splitlines() if x.strip()]
    head = lines[0] if lines else ""
    for_date = head.split("Trade Date")[-1].strip(" :") if "Trade Date" in head else ""
    syms = {x.split(",", 1)[1].strip().upper() for x in lines[1:] if "," in x}
    return dict(date=for_date, symbols=syms)


def _fetch_events() -> dict[str, list[dict]]:
    s = requests.Session()
    s.headers.update(UA)
    s.get("https://www.nseindia.com/", timeout=15)                    # sets the cookies the API needs
    r = s.get(EVENTS_URL, headers={"Referer": "https://www.nseindia.com/companies-listing/corporate-filings-event-calendar"}, timeout=15)
    r.raise_for_status()
    out: dict[str, list[dict]] = {}
    for e in r.json():
        try:
            d = dt.datetime.strptime(e["date"], "%d-%b-%Y").date()
        except Exception:
            continue
        out.setdefault(str(e.get("symbol", "")).upper(), []).append(dict(date=d, purpose=e.get("purpose") or "Board meeting"))
    return out


def ban_list() -> dict | None:
    return _cached("ban", 1800, _fetch_ban)


def events() -> dict[str, list[dict]] | None:
    return _cached("events", 6 * 3600, _fetch_events)


def risk_block(symbol: str, today: dt.date | None = None) -> str | None:
    """Why a pick must not be shown (F&O ban, results inside the holding window), or None."""
    today = today or dt.date.today()
    b = ban_list()
    if b and symbol.upper() in b["symbols"]:
        return f"In the F&O ban for {b['date'] or 'the next session'}: no new positions allowed"
    ev = events()
    for e in (ev or {}).get(symbol.upper(), []):
        if today <= e["date"] <= today + dt.timedelta(days=HOLD_DAYS) and "result" in e["purpose"].lower():
            return f"Results on {e['date']:%d %b}, inside the {HOLD_DAYS}-day holding window"
    return None


def _item(key, label, status, detail, **extra):
    return dict(key=key, label=label, status=status, detail=detail, **extra)


def checklist(p: dict, today: dt.date | None = None) -> list[dict]:
    """ok / warn / unknown items for one pick (side +1 long, -1 short). Blocking cases are filtered out before this."""
    today = today or dt.date.today()
    sym, side = p["symbol"].upper(), int(p["side"])
    items = []

    agree = (p.get("oi") or {}).get("agree", "unknown")
    oi_txt = {"confirms": ("ok", "Fresh positions are building on the trade's side"),
              "weak": ("warn", "Short covering or long unwinding: a weaker move"),
              "against": ("warn", "OI points the other way"),
              "unknown": ("unknown", "No clear OI change")}[agree]
    items.append(_item("oi", "Futures OI", *oi_txt))

    b = ban_list()
    items.append(_item("ban", "F&O ban", "ok", f"Not in the ban list for {b['date']}" if b and b["date"] else "Not in the ban list")
                 if b is not None else _item("ban", "F&O ban", "unknown", "Couldn't reach NSE's ban list"))

    ev = events()
    if ev is None:
        items.append(_item("events", "Board meetings", "unknown", "Couldn't reach NSE's event calendar"))
    else:
        soon = [e for e in ev.get(sym, []) if today <= e["date"] <= today + dt.timedelta(days=HOLD_DAYS)]
        items.append(_item("events", "Board meetings", "warn", "; ".join(f"{e['purpose']} on {e['date']:%d %b}" for e in soon))
                     if soon else _item("events", "Board meetings", "ok", f"None announced in the next {HOLD_DAYS} days"))

    try:
        heads = news.symbol_news(p["symbol"], p.get("name"), n=8)
    except Exception:
        heads = None
    if heads is None:
        items.append(_item("news", "News", "unknown", "Couldn't load news"))
    else:
        cut = dt.datetime.now().astimezone() - dt.timedelta(days=NEWS_DAYS)
        recent = [h for h in heads if h["when"] and h["when"] >= cut]
        pos = sum(h["mood"] == "positive" for h in recent)
        neg = sum(h["mood"] == "negative" for h in recent)
        against, with_ = (neg, pos) if side > 0 else (pos, neg)
        top = [dict(title=h["title"], link=h["link"], source=h["source"], mood=h["mood"], age=news.age(h["when"])) for h in recent[:3]]
        if not recent:
            items.append(_item("news", "News", "ok", f"No headlines in the last {NEWS_DAYS} days", headlines=[]))
        elif against >= 2 and against > with_:
            items.append(_item("news", "News", "warn", f"{against} of {len(recent)} recent headlines read against the trade", headlines=top))
        else:
            items.append(_item("news", "News", "ok", f"{len(recent)} recent headlines: {pos} positive, {neg} negative", headlines=top))
    return items
