"""Continuous front-month daily history for MCX commodities (like TradingView's NATURALGAS1!), built from MCX's own
free bhavcopy service: expired contracts are fetched once (one request per contract) and kept on disk forever; the live
contract comes from Upstox. Unadjusted: each day uses the contract with the nearest expiry on or after that day."""
from __future__ import annotations

import datetime as dt
import json
import pickle
import re
import threading
import time

import pandas as pd
import requests

from scanner.universe import CACHE, master

BASE = "https://www.mcxindia.com/market-data/bhavcopy"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15"
STORE = CACHE / "mcx_contracts.pkl"           # (root, expiry) -> daily frame of an EXPIRED contract (never changes)
_lock = threading.Lock()
_mem: dict = {}


def _session() -> requests.Session:
    s = _mem.get("session")
    if s is None:
        s = requests.Session()
        s.headers.update({"User-Agent": UA, "Referer": BASE, "X-Requested-With": "XMLHttpRequest",
                          "Accept": "application/json"})
        _mem["session"] = s
    return s


def expiries(root: str) -> list[dt.date]:
    """All futures expiries MCX lists for a commodity (from the bhavcopy page's symbol list, cached daily)."""
    today = dt.date.today()
    f = CACHE / f"mcx_symbols_{today.isoformat()}.json"
    if "symbols" not in _mem or _mem.get("symbols_day") != today:
        if f.exists():
            rows = json.loads(f.read_text())
        else:
            page = _session().get(BASE, timeout=30).text
            m = re.search(r'id="symbol-data"[^>]*>(.*?)</', page, re.S)
            rows = json.loads(m.group(1)) if m else []
            CACHE.mkdir(exist_ok=True)
            for old in CACHE.glob("mcx_symbols_*.json"):
                old.unlink(missing_ok=True)
            f.write_text(json.dumps(rows))
        _mem.update(symbols=rows, symbols_day=today)
    out = set()
    for x in _mem["symbols"]:
        if (x.get("SymbolValue") or "").upper() == root and x.get("InstrumentName") == "FUTCOM":
            try:
                out.add(dt.datetime.strptime(x["ExpiryDate"], "%d%b%Y").date())
            except (KeyError, ValueError):
                pass
    return sorted(out)


def _contract(root: str, expiry: dt.date, start: dt.date) -> pd.DataFrame:
    r = _session().get(f"{BASE}/GetCommoditywiseBhavCopy", timeout=30, params={
        "InstrumentName": "FUTCOM", "Symbol": root, "Expiry": expiry.strftime("%d%b%Y").upper(),
        "fromDate": start.strftime("%d/%m/%Y"), "toDate": expiry.strftime("%d/%m/%Y")})
    rows = (r.json() or {}).get("Data") or []
    recs = []
    for x in rows:
        try:
            day = dt.datetime.strptime(x["DateDisplay"], "%d %b %Y")
        except (KeyError, ValueError):
            continue
        if x.get("Close"):
            recs.append(dict(ts=day, open=x["Open"] or x["Close"], high=x["High"] or x["Close"],
                             low=x["Low"] or x["Close"], close=x["Close"], volume=x.get("Volume") or 0,
                             oi=x.get("OpenInterest") or 0))
    df = pd.DataFrame(recs)
    return df.set_index("ts").sort_index() if len(df) else df


def stitch(key: str, live: pd.DataFrame, days: int = 610) -> pd.DataFrame:
    """Front-month continuous daily series ending with the live contract `key` (an MCX_FO futures key).
    Falls back to the live contract alone if MCX can't be reached."""
    info = next((x for x in master() if x.get("instrument_key") == key), None)
    if not info:
        return live
    root = info["underlying_symbol"]
    cur_exp = dt.datetime.fromtimestamp(info["expiry"] / 1000).date()
    today = dt.date.today()
    ck = (key, today, len(live), live.index[-1] if len(live) else None)
    if _mem.get(("stitched", key), (None,))[0] == ck:
        return _mem[("stitched", key)][1]
    try:
        with _lock:
            store = _mem.get("store")
            if store is None:
                store = pickle.loads(STORE.read_bytes()) if STORE.exists() else {}
                _mem["store"] = store
            start = today - dt.timedelta(days=days)
            past = [e for e in expiries(root) if start <= e < cur_exp]
            changed = False
            for i, e in enumerate(past):
                if (root, e) in store or e >= today:
                    continue
                prev = past[i - 1] if i else start
                store[(root, e)] = _contract(root, e, prev)
                changed = True
                time.sleep(0.3)                                  # be polite to mcxindia.com
            if changed:
                tmp = STORE.with_suffix(".tmp")
                tmp.write_bytes(pickle.dumps(store))
                tmp.replace(STORE)
                import cachesync                       # hosted: keep a copy across restarts
                cachesync.changed(STORE.name)
        parts, lo = [], pd.Timestamp(start)
        for e in past:                                           # each contract only while it was the front month
            df = store.get((root, e))
            if df is not None and len(df):
                seg = df[(df.index >= lo) & (df.index <= pd.Timestamp(e))]
                parts.append(seg)
            lo = pd.Timestamp(e) + pd.Timedelta(days=1)
        parts.append(live[live.index >= lo])
        out = pd.concat([p for p in parts if len(p)]).sort_index()
        out = out[~out.index.duplicated(keep="last")]
    except Exception:
        out = live
    _mem[("stitched", key)] = (ck, out)
    return out
