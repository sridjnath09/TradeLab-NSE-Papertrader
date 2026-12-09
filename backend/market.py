"""Read-only Upstox market data used by the paper trader. No order APIs are called here."""
from __future__ import annotations

import datetime as dt
import logging
import os
import pathlib
import time

import upstox_client
from upstox_client.rest import ApiException

_HERE = pathlib.Path(__file__).resolve().parent
# settings file: $ENV_FILE, else the first .env found in trader_web/ or the folder above it (shared with paper_trader)
ENV_FILE = pathlib.Path(os.environ["ENV_FILE"]) if os.environ.get("ENV_FILE") else next(
    (p / ".env" for p in (_HERE.parent, _HERE.parent.parent) if (p / ".env").exists()), _HERE.parent / ".env")

UNDERLYINGS = {
    "NIFTY 50": "NSE_INDEX|Nifty 50",
    "BANK NIFTY": "NSE_INDEX|Nifty Bank",
    "FIN NIFTY": "NSE_INDEX|Nifty Fin Service",
    "MIDCAP NIFTY": "NSE_INDEX|NIFTY MID SELECT",
    "SENSEX": "BSE_INDEX|SENSEX",
    "CRUDE OIL (MCX)": "MCX|CRUDEOIL",       # pseudo-key: options sit on the monthly futures
    "NATURAL GAS (MCX)": "MCX|NATURALGAS",
}

SYMBOL_ROOT = {"NIFTY 50": "NIFTY", "BANK NIFTY": "BANKNIFTY", "FIN NIFTY": "FINNIFTY",
               "MIDCAP NIFTY": "MIDCPNIFTY", "SENSEX": "SENSEX", "CRUDE OIL (MCX)": "CRUDEOIL",
               "NATURAL GAS (MCX)": "NATURALGAS"}

MCX_STRIKES_EACH_SIDE = 25


def is_mcx(key: str) -> bool:
    return key.startswith("MCX")


def env_value(name: str) -> str | None:
    """A setting from the environment or ../.env (e.g. APP_PIN, NTFY_TOPIC)."""
    if os.environ.get(name):
        return os.environ[name]
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            if line.strip().startswith(name + "="):
                return line.split("=", 1)[1].strip().strip('"\'') or None
    return _gcp_secret(name)


_gcp_cache: dict[str, str | None] = {}
gcp_last_error: str | None = None


def _gcp_secret(name: str) -> str | None:
    """Fallback for hosted runs: read `name` from Google Secret Manager when GCP_SECRET_PROJECT is set.
    Auth comes from GOOGLE_APPLICATION_CREDENTIALS (a read-only service-account key). Never raises."""
    project = os.environ.get("GCP_SECRET_PROJECT")
    if not project:
        return None
    if name not in _gcp_cache:
        try:
            from google.cloud import secretmanager
            res = secretmanager.SecretManagerServiceClient(credentials=__import__('cloud').credentials()).access_secret_version(
                name=f"projects/{project}/secrets/{name}/versions/latest")
            _gcp_cache[name] = res.payload.data.decode()
        except Exception as e:
            global gcp_last_error
            gcp_last_error = f"{type(e).__name__}: {str(e)[:160]}"
            logging.getLogger("market").warning("Secret Manager lookup of %s failed: %s: %s", name, type(e).__name__, str(e)[:200])
            _gcp_cache[name] = None
    return _gcp_cache[name]


def _token() -> str:
    """Market data token: the 1-year extended token if present, else the daily token.
    Each lookup goes environment -> ../.env -> Google Secret Manager (hosted runs)."""
    tok = os.environ.get("UPSTOX_ACCESS_TOKEN") or env_value("upstox_api") or env_value("UPSTOX_ACCESS_TOKEN")
    if not tok:
        raise RuntimeError("No Upstox token found (looked in the environment, ../.env and Secret Manager)")
    return tok


_client = None


def client() -> upstox_client.ApiClient:
    global _client
    if _client is None:
        cfg = upstox_client.Configuration()
        cfg.access_token = _token()
        _client = upstox_client.ApiClient(cfg)
    return _client


def _retry(fn, *a, **kw):
    for attempt in range(3):
        try:
            return fn(*a, **kw)
        except ApiException as e:
            if e.status == 429 and attempt < 2:
                time.sleep(1 + attempt)
                continue
            raise


# ---------- contracts / expiries ----------
_contract_cache: dict[str, tuple[float, list[dict]]] = {}


def contracts(underlying_key: str) -> list[dict]:
    hit = _contract_cache.get(underlying_key)
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    if underlying_key.startswith("MCX|"):
        rows = _mcx_contracts(underlying_key.split("|", 1)[1])
    else:
        data = _retry(upstox_client.OptionsApi(client()).get_option_contracts, underlying_key).data or []
        rows = [c.to_dict() for c in data]
    _contract_cache[underlying_key] = (time.time(), rows)
    return rows


def _mcx_contracts(root: str, n_futures: int = 3) -> list[dict]:
    """Options on the nearest monthly futures of an MCX commodity. Each row carries its futures key."""
    r = _retry(upstox_client.InstrumentsApi(client()).search_instrument, root, exchanges="MCX", segments="FUT", records=10)
    futs = [x if isinstance(x, dict) else x.to_dict() for x in (r.data or [])]
    futs = sorted((f for f in futs if f.get("trading_symbol", "").startswith(root + " FUT")), key=lambda f: f["expiry"])
    rows = []
    for f in futs[:n_futures]:
        for c in _retry(upstox_client.OptionsApi(client()).get_option_contracts, f["instrument_key"]).data or []:
            c = c.to_dict()
            c["future_key"], c["future_symbol"] = f["instrument_key"], f["trading_symbol"]
            rows.append(c)
    return rows


def _as_date(x) -> dt.date:
    return x.date() if isinstance(x, dt.datetime) else dt.date.fromisoformat(str(x)[:10])


def chain_underlying(underlying_key: str, expiry: dt.date) -> tuple[str, str]:
    """(price key, label) that the chain is quoted against: the index, or for MCX the futures contract."""
    if not underlying_key.startswith("MCX|"):
        return underlying_key, underlying_key.split("|", 1)[1]
    c = next(c for c in contracts(underlying_key) if _as_date(c["expiry"]) == expiry)
    return c["future_key"], c["future_symbol"]


def expiries(underlying_key: str) -> list[dt.date]:
    today = dt.date.today()
    exps = {_as_date(c["expiry"]) for c in contracts(underlying_key)}
    return sorted(e for e in exps if e >= today)


def lot_size(underlying_key: str) -> int:
    cs = contracts(underlying_key)
    return int(cs[0]["lot_size"]) if cs else 1


# ---------- option chain ----------
def option_chain(underlying_key: str, expiry: dt.date) -> tuple[float, list[dict]]:
    """Return (spot, rows). Each row: strike + CE/PE dicts with key, ltp, bid, ask, oi, iv, delta, theta."""
    if underlying_key.startswith("MCX|"):
        return _mcx_chain(underlying_key, expiry)
    data = _retry(upstox_client.OptionsApi(client()).get_put_call_option_chain,
                  underlying_key, expiry.isoformat()).data or []
    spot, rows = 0.0, []
    for r in data:
        r = r.to_dict()
        spot = r.get("underlying_spot_price") or spot
        row = {"strike": r["strike_price"]}
        for side, k in (("CE", "call_options"), ("PE", "put_options")):
            o = r.get(k) or {}
            md, g = o.get("market_data") or {}, o.get("option_greeks") or {}
            row[side] = {
                "key": o.get("instrument_key"), "ltp": md.get("ltp"), "bid": md.get("bid_price"),
                "ask": md.get("ask_price"), "oi": md.get("oi"), "prev_oi": md.get("prev_oi"),
                "volume": md.get("volume"), "close": md.get("close_price"),
                "iv": g.get("iv"), "delta": g.get("delta"), "theta": g.get("theta"),
            }
        rows.append(row)
    rows.sort(key=lambda x: x["strike"])
    return float(spot), rows


def _mcx_chain(underlying_key: str, expiry: dt.date) -> tuple[float, list[dict]]:
    """Upstox's option-chain API is empty for MCX, so build it from contracts + full quotes + greeks."""
    fut_key, _ = chain_underlying(underlying_key, expiry)
    spot = float(ltp([fut_key]).get(fut_key) or 0)
    legs = [c for c in contracts(underlying_key) if _as_date(c["expiry"]) == expiry]
    strikes = sorted({c["strike_price"] for c in legs})
    if not strikes:
        return spot, []
    atm = min(range(len(strikes)), key=lambda i: abs(strikes[i] - spot))
    keep = set(strikes[max(0, atm - MCX_STRIKES_EACH_SIDE): atm + MCX_STRIKES_EACH_SIDE + 1])
    legs = [c for c in legs if c["strike_price"] in keep]
    keys = [c["instrument_key"] for c in legs]

    api = upstox_client.MarketQuoteV3Api(client())
    full, greeks = {}, {}
    for i in range(0, len(keys), 100):
        for v in (_retry(api.get_full_market_quote_v3, instrument_key=",".join(keys[i:i + 100])).data or {}).values():
            v = v.to_dict(); full[v["instrument_token"]] = v
    for i in range(0, len(keys), 50):
        for v in (_retry(api.get_market_quote_option_greek, instrument_key=",".join(keys[i:i + 50])).data or {}).values():
            v = v.to_dict(); greeks[v["instrument_token"]] = v

    rows = {s: {"strike": s, "CE": {"key": None}, "PE": {"key": None}} for s in sorted(keep)}
    for c in legs:
        f, g = full.get(c["instrument_key"], {}), greeks.get(c["instrument_key"], {})
        depth = f.get("depth") or {}
        rows[c["strike_price"]][c["instrument_type"]] = {
            "key": c["instrument_key"], "ltp": f.get("last_price"),
            "bid": next((b["price"] for b in depth.get("buy") or [] if b.get("price")), None),
            "ask": next((s["price"] for s in depth.get("sell") or [] if s.get("price")), None),
            "oi": f.get("oi"), "prev_oi": f.get("previous_oi"), "volume": f.get("volume"),
            "close": f.get("prev_close_price"),
            "iv": g["iv"] * 100 if g.get("iv") is not None else None,      # greeks API gives a fraction
            "delta": g.get("delta"), "theta": g.get("theta"),
        }
    return spot, list(rows.values())


# ---------- quotes ----------
def quotes(keys: list[str]) -> dict[str, dict]:
    """instrument_key -> {ltp, bid, ask}. Uses full quote (market depth) so fills hit real bid/ask."""
    out: dict[str, dict] = {}
    keys = [k for k in dict.fromkeys(keys) if k]
    api = upstox_client.MarketQuoteV3Api(client())
    for i in range(0, len(keys), 100):
        chunk = keys[i:i + 100]
        data = _retry(api.get_full_market_quote_v3, instrument_key=",".join(chunk)).data or {}
        for v in data.values():
            v = v.to_dict()
            depth = v.get("depth") or {}
            buy, sell = depth.get("buy") or [], depth.get("sell") or []
            bid = next((b["price"] for b in buy if b.get("price")), None)
            ask = next((s["price"] for s in sell if s.get("price")), None)
            ltp = v.get("last_price")
            if ltp is None:
                ltp = (v.get("ohlc") or {}).get("close")
            prev = v.get("prev_close_price") or ((ltp - v["net_change"]) if ltp and v.get("net_change") is not None else None)
            out[v.get("instrument_token")] = {"ltp": ltp, "bid": bid, "ask": ask, "prev_close": prev}
    return out


def ltp(keys: list[str]) -> dict[str, float]:
    keys = [k for k in dict.fromkeys(keys) if k]
    if not keys:
        return {}
    data = _retry(upstox_client.MarketQuoteV3Api(client()).get_ltp, instrument_key=",".join(keys)).data or {}
    return {v.instrument_token: v.last_price for v in data.values()}


# ---------- candles (charts) ----------
def candles(key: str, unit: str, interval: int, days: int) -> list[list]:
    """[ts, open, high, low, close, volume] oldest first: past `days` of history plus today's intraday bars."""
    api = upstox_client.HistoryV3Api(client())
    today = dt.date.today()
    rows = {}
    try:
        h = _retry(api.get_historical_candle_data1, key, unit, interval, today.isoformat(),
                   (today - dt.timedelta(days=days)).isoformat())
        rows.update({c[0]: c for c in (h.data.candles or [])})
    except ApiException as e:
        if e.status != 400:          # 400 = no history for this range (e.g. a new contract)
            raise
    if unit != "days":
        try:
            i = _retry(api.get_intra_day_candle_data, key, unit, interval)
            rows.update({c[0]: c for c in (i.data.candles or [])})
        except ApiException as e:
            if e.status != 400:
                raise
    return [rows[t][:6] for t in sorted(rows)]


# ---------- market hours ----------
def mcx_close(d: dt.date) -> dt.time:
    """MCX evening session ends 23:30 while US daylight saving is on, 23:55 otherwise."""
    march = dt.date(d.year, 3, 8); dst_start = march + dt.timedelta(days=(6 - march.weekday()) % 7)
    nov = dt.date(d.year, 11, 1); dst_end = nov + dt.timedelta(days=(6 - nov.weekday()) % 7)
    return dt.time(23, 30) if dst_start <= d < dst_end else dt.time(23, 55)


def market_open(exchange_prefix: str = "NSE", now: dt.datetime | None = None) -> bool:
    now = now or dt.datetime.now()
    if now.weekday() >= 5:
        return False
    t = now.time()
    if is_mcx(exchange_prefix):
        return dt.time(9, 0) <= t <= mcx_close(now.date())
    return dt.time(9, 15) <= t <= dt.time(15, 30)
