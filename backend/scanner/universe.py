"""What the scanner looks at: indices, Nifty 500 + F&O stocks, MCX commodities - resolved to Upstox instrument keys
from the public instrument master (downloaded once a day, ~4 MB)."""
from __future__ import annotations

import datetime as dt
import gzip
import json
import pathlib
import sys
import threading

import pandas as pd
import requests

MASTER_URL = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz"
CACHE = pathlib.Path(__file__).resolve().parent.parent / ".cache"
HERE = pathlib.Path(__file__).resolve().parent

# Indices shown anywhere in the app (scanner, search, watchlist, option tools). INDICES below stays the full name map.
SHOWN_INDICES = ("NIFTY 50", "SENSEX", "BANK NIFTY")
INDICES = {   # display name -> trading_symbol in the master
    "NIFTY 50": "NIFTY", "BANK NIFTY": "BANKNIFTY", "FIN NIFTY": "FINNIFTY", "MIDCAP SELECT": "MIDCPNIFTY",
    "SENSEX": "SENSEX", "BANKEX": "BANKEX", "NIFTY NEXT 50": "NIFTYNXT50", "NIFTY 500": "NIFTY 500",
    "NIFTY MIDCAP 100": "NIFTY MIDCAP 100", "NIFTY SMALLCAP 100": "NIFTY SMLCAP 100", "INDIA VIX": "INDIA VIX",
    "NIFTY IT": "NIFTY IT", "NIFTY AUTO": "NIFTY AUTO", "NIFTY PHARMA": "NIFTY PHARMA", "NIFTY FMCG": "NIFTY FMCG",
    "NIFTY METAL": "NIFTY METAL", "NIFTY REALTY": "NIFTY REALTY", "NIFTY ENERGY": "NIFTY ENERGY",
    "NIFTY PSU BANK": "NIFTY PSU BANK", "NIFTY PVT BANK": "NIFTY PVT BANK", "NIFTY MEDIA": "NIFTY MEDIA",
    "NIFTY INFRA": "NIFTY INFRA", "NIFTY OIL & GAS": "NIFTY OIL AND GAS", "NIFTY HEALTHCARE": "NIFTY HEALTHCARE",
    "NIFTY CONSUMER DURABLES": "NIFTY CONSR DURBL",
}
COMMODITIES = ["CRUDEOIL", "NATURALGAS", "GOLD", "GOLDM", "SILVER", "SILVERM", "COPPER", "ZINC", "ALUMINIUM", "LEAD",
               "NICKEL"]

_lock = threading.Lock()
_mem: dict = {}


def master() -> list[dict]:
    """The Upstox instrument master, cached on disk for the day."""
    today = dt.date.today().isoformat()
    if _mem.get("day") == today:
        return _mem["rows"]
    with _lock:
        if _mem.get("day") == today:
            return _mem["rows"]
        CACHE.mkdir(exist_ok=True)
        f = CACHE / f"instruments_{today}.json.gz"
        if not f.exists():
            for old in CACHE.glob("instruments_*.json.gz"):
                old.unlink(missing_ok=True)
            f.write_bytes(requests.get(MASTER_URL, timeout=60).content)
        _mem.update(day=today, rows=[_slim(x) for x in _stream(f) if x.get("segment") in SEGMENTS])
        return _mem["rows"]


# The full master is ~140k instruments; json.loads of it held ~375 MB (more than Render's 512 MB box can spare next to
# the scanners). Parsing one object at a time and keeping only the segments and fields the app reads costs ~50 MB.
SEGMENTS = {"NSE_EQ", "NSE_INDEX", "BSE_INDEX", "NSE_FO", "BSE_FO", "MCX_FO"}
FIELDS = ("segment", "name", "short_name", "instrument_type", "instrument_key", "trading_symbol", "lot_size",
          "qty_multiplier", "strike_price", "underlying_symbol", "underlying_type", "underlying_key", "expiry")
_INTERN = ("segment", "instrument_type", "underlying_symbol", "underlying_type", "underlying_key", "name")


def _slim(x: dict) -> dict:
    out = {k: x[k] for k in FIELDS if k in x}
    for k in _INTERN:
        if isinstance(out.get(k), str):
            out[k] = sys.intern(out[k])
    return out


def _stream(path: pathlib.Path):
    """Yield the objects of the gzipped JSON array one at a time (never the whole list in memory)."""
    dec = json.JSONDecoder()
    buf, pos = "", 0
    with gzip.open(path, "rt", encoding="utf-8") as f:
        while True:
            chunk = f.read(1 << 20)
            buf, pos = buf[pos:] + chunk, 0
            while True:
                while pos < len(buf) and buf[pos] in " \n\r\t,[]":
                    pos += 1
                if pos >= len(buf):
                    break
                try:
                    x, pos = dec.raw_decode(buf, pos)
                except ValueError:
                    if not chunk:
                        raise
                    break                                      # object cut at the chunk edge: read more
                yield x
            if not chunk:
                return


def _expiry(x) -> dt.date:
    return dt.datetime.fromtimestamp(x["expiry"] / 1000).date()


def build() -> pd.DataFrame:
    """One row per scannable instrument: name, segment, key (what we chart), fut_key (for OI), sector, cap, lot."""
    m = master()
    today = dt.date.today()
    by_sym = {(x["segment"], x["trading_symbol"]): x for x in m if x["segment"] in ("NSE_EQ", "NSE_INDEX", "BSE_INDEX")}
    futs: dict[str, dict] = {}                       # underlying_key -> nearest live future
    for x in m:
        if x.get("instrument_type") == "FUT" and x["segment"] in ("NSE_FO", "BSE_FO") and _expiry(x) >= today:
            k = x["underlying_key"]
            if k not in futs or _expiry(x) < _expiry(futs[k]):
                futs[k] = x
    rows = []
    for name, ts in INDICES.items():
        if name not in SHOWN_INDICES:
            continue
        x = by_sym.get(("NSE_INDEX", ts)) or by_sym.get(("BSE_INDEX", ts))
        if x:
            f = futs.get(x["instrument_key"])
            rows.append(dict(symbol=name, name=x.get("name", name), segment="Index", key=x["instrument_key"],
                             fut_key=f and f["instrument_key"], lot=f and f["lot_size"], sector="Index", cap="index"))
    n500 = pd.read_csv(HERE / "nifty500.csv")
    info = {r.Symbol: r for r in n500.itertuples()}
    fno_syms = {f["underlying_symbol"] for f in futs.values() if f.get("underlying_type") == "EQUITY"}
    for sym in sorted(set(info) | fno_syms):
        x = by_sym.get(("NSE_EQ", sym))
        if not x:
            continue
        f = futs.get(x["instrument_key"])
        r = info.get(sym)
        rows.append(dict(symbol=sym, name=x.get("short_name") or x.get("name"), segment="Stock", key=x["instrument_key"],
                         fut_key=f and f["instrument_key"], lot=f and f["lot_size"],
                         sector=r.Industry if r is not None else "Other", cap=r.cap if r is not None else "F&O"))
    mcx: dict[str, dict] = {}
    for x in m:
        if x["segment"] == "MCX_FO" and x.get("instrument_type") == "FUT" and x.get("underlying_symbol") in COMMODITIES \
                and _expiry(x) >= today:                        # roll on expiry day, like TradingView's "1!"
            s = x["underlying_symbol"]
            if s not in mcx or _expiry(x) < _expiry(mcx[s]):
                mcx[s] = x
    for s in COMMODITIES:
        if s in mcx:
            x = mcx[s]
            rows.append(dict(symbol=s, name=x["trading_symbol"], segment="Commodity", key=x["instrument_key"],
                             fut_key=x["instrument_key"], lot=x["lot_size"], sector="Commodity", cap="MCX"))
    df = pd.DataFrame(rows).drop_duplicates("key")
    df["fno"] = df.fut_key.notna()
    return df.reset_index(drop=True)


def option_expiries(underlying_key: str) -> list[dt.date]:
    """Live option expiries for an index/stock (NSE/BSE) or, for MCX, for the commodity's future."""
    m = master()
    today = dt.date.today()
    if underlying_key.startswith("MCX_FO"):
        fut = next((x for x in m if x["instrument_key"] == underlying_key), None)
        if not fut:
            return []
        exps = {_expiry(x) for x in m if x["segment"] == "MCX_FO" and x.get("instrument_type") in ("CE", "PE")
                and x.get("underlying_key") == underlying_key}
    else:
        exps = {_expiry(x) for x in m if x.get("instrument_type") in ("CE", "PE")
                and x.get("underlying_key") == underlying_key}
    return sorted(e for e in exps if e >= today)
