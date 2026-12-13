"""Company facts from NSE's public JSON endpoints: shareholding pattern (promoter %), promoter pledges, board
meetings (results dates) and corporate announcements. NSE blocks some clients; every call fails soft (None / [])
and results are cached, so a blocked or slow NSE never breaks a review."""
from __future__ import annotations

import datetime as dt
import threading
import time

import requests

API = "https://www.nseindia.com/api/"
HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
           "Accept": "application/json, text/plain, */*", "Accept-Language": "en-IN,en;q=0.9", "Referer": "https://www.nseindia.com/"}
TTL = 6 * 3600
_cache: dict[tuple, tuple[float, object]] = {}
_lock = threading.Lock()
_session: requests.Session | None = None


def _get(path: str, symbol: str):
    k = (path, symbol)
    with _lock:
        hit = _cache.get(k)
    if hit and time.time() - hit[0] < TTL:
        return hit[1]
    global _session
    if _session is None:
        _session = requests.Session()
        _session.headers.update(HEADERS)
    try:
        r = _session.get(f"{API}{path}?index=equities&symbol={requests.utils.quote(symbol)}", timeout=12)
        v = r.json() if r.ok and "json" in r.headers.get("content-type", "") else None
    except Exception:
        v = None
    with _lock:
        _cache[k] = (time.time() if v is not None else time.time() - TTL + 600, v)   # failures retried after 10 min
    return v


def _date(s: str | None) -> dt.date | None:
    for fmt in ("%d-%b-%Y", "%d-%b-%Y %H:%M:%S", "%d-%B-%Y"):
        try:
            return dt.datetime.strptime((s or "").strip().title(), fmt).date()
        except ValueError:
            continue
    return None


def shareholding(symbol: str) -> dict | None:
    """Promoter % for the last quarters (newest first) and its change."""
    d = _get("corporate-share-holdings-master", symbol)
    if not isinstance(d, list) or not d:
        return None
    q = []
    for x in d[:6]:
        try:
            q.append(dict(quarter=_date(x.get("date")).isoformat(), promoter=float(x.get("pr_and_prgrp")), public=float(x.get("public_val"))))
        except (TypeError, ValueError, AttributeError):
            continue
    if not q:
        return None
    out = dict(latest=q[0], quarters=q)
    if len(q) > 1:
        out["change_1q"] = round(q[0]["promoter"] - q[1]["promoter"], 2)
    if len(q) > 4:
        out["change_1y"] = round(q[0]["promoter"] - q[4]["promoter"], 2)
    return out


def pledge(symbol: str) -> float | None:
    """Promoter shares pledged, % of promoter holding (latest filing), if NSE has a record."""
    d = _get("corporate-pledgedata", symbol)
    rows = (d or {}).get("data") if isinstance(d, dict) else None
    if not rows:
        return 0.0 if isinstance(d, dict) else None
    for key in ("per3", "percPromoterSharesPledged", "perc_promoter_shares_pledged"):
        try:
            return float(rows[0].get(key))
        except (TypeError, ValueError):
            continue
    return None


def events(symbol: str) -> dict:
    """Next / last board meeting (results dates) and the latest announcements."""
    today = dt.date.today()
    bm = _get("corporate-board-meetings", symbol)
    meets = []
    for x in bm if isinstance(bm, list) else []:
        d = _date(x.get("bm_date"))
        if d:
            meets.append(dict(date=d.isoformat(), purpose=(x.get("bm_purpose") or "").strip(), desc=(x.get("bm_desc") or "").strip()[:160]))
    upcoming = sorted([m for m in meets if m["date"] >= today.isoformat()], key=lambda m: m["date"])
    ann = _get("corporate-announcements", symbol)
    anns = []
    for x in (ann if isinstance(ann, list) else [])[:6]:
        anns.append(dict(date=(x.get("an_dt") or "")[:11], category=(x.get("desc") or "").strip(), text=(x.get("attchmntText") or "").strip()[:220],
                         url=x.get("attchmntFile") if str(x.get("attchmntFile") or "").startswith("http") else None))
    return dict(next_meeting=upcoming[0] if upcoming else None, recent_meetings=[m for m in meets if m["date"] < today.isoformat()][:2],
                announcements=anns)
