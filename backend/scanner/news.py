"""Latest headlines: market feeds (Economic Times, Livemint, Google News) and per-symbol Google News search.
Sentiment is a simple keyword tag (positive / negative / neutral) - a reading aid, not a signal."""
from __future__ import annotations

import concurrent.futures as cf
import datetime as dt
import email.utils
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET

import requests

HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15"}
MARKET_FEEDS = {
    "Economic Times": "https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms",
    "Livemint": "https://www.livemint.com/rss/markets",
    "Google News": "https://news.google.com/rss/search?q=Sensex+OR+Nifty+stock+market+when:1d&hl=en-IN&gl=IN&ceid=IN:en",
}
POS = re.compile(r"\b(surge|surges|soar|soars|jump|jumps|rall(y|ies)|gain|gains|rise|rises|climb|record high|upgrade|"
                 r"beats?|outperform|bullish|buy rating|order win|wins|bags|profit up|strong|boost|approval|top gainer|"
                 r"upgrades?|raises target|hikes target|overweight)\b", re.I)
NEG = re.compile(r"\b(plunge|plunges|slump|slumps|fall|falls|drop|drops|sink|sinks|tumble|crash|downgrade|miss(es)?|"
                 r"weak|loss|losses|bearish|sell rating|probe|penalty|raid|fraud|default|resigns|cut|cuts|top loser|slide|"
                 r"slips|downgrades?|lowers target|underperforms?|underweight)\b", re.I)
_cache: dict[str, tuple[float, list[dict]]] = {}


def _parse(xml: bytes, source: str | None) -> list[dict]:
    out = []
    for it in ET.fromstring(xml).findall(".//item"):
        title = (it.findtext("title") or "").strip()
        src = source
        s = it.find("source")
        if s is not None and s.text:
            src = s.text.strip()
            title = re.sub(rf"\s+-\s+{re.escape(src)}$", "", title)
        try:
            when = email.utils.parsedate_to_datetime(it.findtext("pubDate")).astimezone()
        except Exception:
            when = None
        pos, neg = len(POS.findall(title)), len(NEG.findall(title))
        out.append(dict(title=title, link=it.findtext("link"), source=src or "", when=when,
                        mood="positive" if pos > neg else "negative" if neg > pos else "neutral"))
    return out


def _get(url: str, source: str | None, ttl: float = 600) -> list[dict]:
    hit = _cache.get(url)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    items = None
    for attempt in range(2):
        try:
            r = requests.get(url, headers=HEADERS, timeout=10)
            r.raise_for_status()
            items = _parse(r.content, source)
            break
        except Exception:
            time.sleep(1.5 * (attempt + 1))
    if items is None:                                   # failed: keep any older copy, and try again in a minute (not 10)
        items = hit[1] if hit else []
        _cache[url] = (time.time() - ttl + 60, items)
        return items
    _cache[url] = (time.time(), items)
    return items


def _dedupe(items: list[dict], n: int) -> list[dict]:
    seen, out = set(), []
    now = dt.datetime.now().astimezone()
    for x in sorted(items, key=lambda x: x["when"] or now - dt.timedelta(days=99), reverse=True):
        k = re.sub(r"\W+", "", x["title"].lower())[:60]
        if k in seen or not x["title"]:
            continue
        seen.add(k)
        out.append(x)
    return out[:n]


def market_news(n: int = 40) -> list[dict]:
    with cf.ThreadPoolExecutor(3) as ex:
        lists = list(ex.map(lambda kv: _get(kv[1], kv[0] if kv[0] != "Google News" else None), MARKET_FEEDS.items()))
    return _dedupe([x for xs in lists for x in xs], n)


def symbol_news(symbol: str, name: str | None = None, n: int = 25) -> list[dict]:
    q = f'"{name}"' if name and len(name) > 3 else symbol
    q += " share OR stock OR shares when:14d"
    url = "https://news.google.com/rss/search?q=" + urllib.parse.quote(q) + "&hl=en-IN&gl=IN&ceid=IN:en"
    return _dedupe(_get(url, None), n)


def age(when: dt.datetime | None) -> str:
    if not when:
        return ""
    s = (dt.datetime.now().astimezone() - when).total_seconds()
    return f"{int(s // 60)}m ago" if s < 3600 else f"{int(s // 3600)}h ago" if s < 86400 else f"{int(s // 86400)}d ago"
