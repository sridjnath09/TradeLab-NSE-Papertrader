"""Instrument lists: the scanner universe (watchlist / search), futures contracts, MCX contract multipliers and
exchange margins (Upstox margin API)."""
from __future__ import annotations

import datetime as dt

import pandas as pd
import upstox_client

import market
from api.cache import ttl_cache
from scanner import universe

PRODUCT_LABEL = {"MIS": "Intraday", "NRML": "Carry (overnight)", "CNC": "Delivery"}
SEG_FUT = {"Index": "Index futures", "Stock": "Stock futures", "Commodity": "Commodity futures"}
MCX_FUTURES = ["CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI", "GOLD", "GOLDM", "GOLDPETAL", "SILVER", "SILVERM",
               "SILVERMIC", "COPPER", "ZINC", "ZINCMINI", "ALUMINIUM", "ALUMINI", "LEAD", "LEADMINI", "NICKEL"]


@ttl_cache(6 * 3600)
def uni() -> pd.DataFrame:
    return universe.build()


def row(symbol: str) -> dict | None:
    u = uni()
    r = u[u.symbol == symbol]
    if r.empty:
        return None
    x = r.iloc[0]
    return dict(symbol=x.symbol, name=x["name"], segment=x.segment, key=x.key, fno=bool(x.fno),
                fut_key=x.fut_key if isinstance(x.fut_key, str) else None,
                lot=int(x.lot) if pd.notna(x.lot) else None, sector=x.sector)


@ttl_cache(6 * 3600)
def _mcx_mult() -> dict:
    """MCX instrument_key -> rupees per price point per unit of quantity (qty_multiplier / lot_size, e.g. 100 for gold)."""
    return {x["instrument_key"]: float(x.get("qty_multiplier") or x["lot_size"]) / float(x["lot_size"] or 1)
            for x in universe.master() if x.get("segment") == "MCX_FO" and x.get("lot_size")}


def contract_mult(key: str) -> float:
    return _mcx_mult().get(key, 1.0) if str(key).startswith("MCX") else 1.0


@ttl_cache(6 * 3600)
def futures_list() -> dict:
    """category -> underlying -> up to 3 live contracts (nearest first)."""
    today = dt.date.today()
    out = {"Index futures": {}, "Stock futures": {}, "Commodity futures": {}}
    for x in universe.master():
        if x.get("instrument_type") != "FUT":
            continue
        exp = dt.datetime.fromtimestamp(x["expiry"] / 1000).date()
        if exp < today:
            continue
        seg, u = x.get("segment"), x.get("underlying_symbol")
        if seg in ("NSE_FO", "BSE_FO"):
            cat = "Index futures" if x.get("underlying_type") == "INDEX" else "Stock futures"
        elif seg == "MCX_FO" and u in MCX_FUTURES:
            cat = "Commodity futures"
        else:
            continue
        lot = int(x["lot_size"])
        mult = float(x.get("qty_multiplier") or lot) / lot if seg == "MCX_FO" else 1.0
        out[cat].setdefault(u, []).append(dict(key=x["instrument_key"], symbol=x["trading_symbol"], expiry=exp,
                                               lot=lot, mult=mult))
    for cat in out:
        out[cat] = {u: sorted(v, key=lambda c: c["expiry"])[:3] for u, v in sorted(out[cat].items())}
    return out


def root(symbol: str, segment: str) -> str:
    """Underlying symbol used by futures/options lists (e.g. 'NIFTY 50' -> 'NIFTY')."""
    return universe.INDICES.get(symbol, symbol) if segment == "Index" else symbol


def option_key(r: dict) -> str:
    """The key option chains are requested with: the index/stock itself, or MCX|ROOT for commodities."""
    return f"MCX|{r['symbol']}" if r["segment"] == "Commodity" else r["key"]


@ttl_cache(120)
def fut_margin(key: str, lot: int, product: str, side: str) -> float | None:
    """Exchange margin for ONE lot from Upstox's margin API (span + exposure, intraday or carry).
    The API takes quantity in units on NSE/BSE (e.g. 65 for a Nifty lot) but in lots on MCX (1)."""
    qty = 1 if str(key).startswith("MCX") else int(lot)
    try:
        body = upstox_client.MarginRequest(instruments=[upstox_client.Instrument(
            instrument_key=key, quantity=qty, product="I" if product == "MIS" else "D", transaction_type=side)])
        return float(upstox_client.ChargeApi(market.client()).post_margin(body).data.final_margin)
    except Exception:
        return None


@ttl_cache(3600)
def expiries(key: str) -> list[dt.date]:
    return market.expiries(key)


@ttl_cache(5)
def chain(key: str, expiry: dt.date):
    return market.option_chain(key, expiry)
