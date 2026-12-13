"""Read-only link to the user's real Upstox account through Upstox's hosted MCP server (mcp.upstox.com).

Flow: "Fetch my portfolio" -> /api/upstox/login registers this app as an OAuth client once (dynamic client
registration, public client + PKCE) and sends the browser to Upstox's own login page -> Upstox redirects back to
/api/upstox/callback with a code -> the code is exchanged for a token -> the MCP tools for holdings, positions and
funds are called and the result is saved as a snapshot (paper DB) for the review page.

Why MCP and not the trading API: the account endpoints of the trading API only answer from the static IP registered
on the account (UDAPI1221); the hosted MCP server is read-only by design (no orders, no fund moves) and works from
anywhere after the user's own login.

The token lives in this process's memory only: never written to disk or the database and never sent to the browser.
A restart (or Upstox's daily expiry) means logging in again; the last snapshot stays.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import logging
import os
import re
import secrets
import threading
import time

import requests

import engine

log = logging.getLogger("upstox_link")
BASE = os.environ.get("UPSTOX_MCP_BASE", "https://mcp.upstox.com").rstrip("/")
MCP_URL = BASE + "/mcp"
PROTOCOL = "2025-06-18"
WANT = {"holdings": re.compile(r"holding", re.I), "positions": re.compile(r"position", re.I),
        "funds": re.compile(r"fund|margin", re.I), "mf": re.compile(r"mutual|\bmf\b|_mf|mf_", re.I)}
SKIP = re.compile(r"order|trade|place|modify|cancel|profile|history|gtt|charge|brokerage", re.I)

_pending: dict[str, dict] = {}            # state -> {verifier, redirect, at}
_token: dict = {}                         # access_token, refresh_token, expires_at, client_id, redirect (memory only)
_lock = threading.Lock()


class LinkError(RuntimeError):
    pass


# ---------------- OAuth ----------------
def _client_id(redirect: str) -> str:
    """One registered public client per callback URL, remembered in the DB (a client id is not a secret)."""
    reg = json.loads(engine.kv_get("upstox_mcp_clients", "{}") or "{}")
    if reg.get(redirect):
        return reg[redirect]
    r = requests.post(BASE + "/register", timeout=20, json=dict(
        client_name="Trader (paper) portfolio review", redirect_uris=[redirect], grant_types=["authorization_code", "refresh_token"],
        response_types=["code"], token_endpoint_auth_method="none"))
    if r.status_code >= 300 or "client_id" not in r.json():
        raise LinkError(f"Upstox didn't accept the app registration ({r.status_code})")
    reg[redirect] = r.json()["client_id"]
    engine.kv_set("upstox_mcp_clients", json.dumps(reg))
    return reg[redirect]


def forget_client(redirect: str | None = None):
    """Drop a registration Upstox no longer recognises, so the next login registers again."""
    reg = json.loads(engine.kv_get("upstox_mcp_clients", "{}") or "{}")
    for k in ([redirect] if redirect else list(reg)):
        reg.pop(k, None)
    engine.kv_set("upstox_mcp_clients", json.dumps(reg))


def login_url(redirect: str) -> str:
    cid = _client_id(redirect)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = secrets.token_urlsafe(24)
    with _lock:
        now = time.time()
        for k in [k for k, v in _pending.items() if now - v["at"] > 600]:
            _pending.pop(k, None)
        _pending[state] = dict(verifier=verifier, redirect=redirect, cid=cid, at=now)
    q = dict(response_type="code", client_id=cid, redirect_uri=redirect, state=state, code_challenge=challenge,
             code_challenge_method="S256", resource=MCP_URL)
    return BASE + "/authorize?" + "&".join(f"{k}={requests.utils.quote(v, safe='')}" for k, v in q.items())


def finish_login(code: str, state: str) -> None:
    with _lock:
        p = _pending.pop(state, None)
    if not p or time.time() - p["at"] > 600:
        raise LinkError("This login link has expired. Click “Fetch my portfolio” again.")
    r = requests.post(BASE + "/token", timeout=20, data=dict(grant_type="authorization_code", code=code, redirect_uri=p["redirect"],
                                                             client_id=p["cid"], code_verifier=p["verifier"], resource=MCP_URL))
    if r.status_code >= 300:
        err = (r.json() if r.headers.get("content-type", "").startswith("application/json") else {}).get("error", "")
        if err in ("invalid_client", "unauthorized_client"):
            forget_client(p["redirect"])
        raise LinkError(f"Upstox didn't issue a token ({err or r.status_code}). Try “Fetch my portfolio” again.")
    _store(r.json(), p["cid"], p["redirect"])


def _store(tok: dict, cid: str, redirect: str):
    with _lock:
        _token.clear()
        _token.update(access_token=tok["access_token"], refresh_token=tok.get("refresh_token"), client_id=cid, redirect=redirect,
                      expires_at=time.time() + float(tok.get("expires_in") or 3600) - 60)


def _refresh() -> bool:
    if not _token.get("refresh_token"):
        return False
    r = requests.post(BASE + "/token", timeout=20, data=dict(grant_type="refresh_token", refresh_token=_token["refresh_token"],
                                                             client_id=_token["client_id"], resource=MCP_URL))
    if r.status_code >= 300:
        return False
    tok = r.json()
    tok.setdefault("refresh_token", _token["refresh_token"])
    _store(tok, _token["client_id"], _token["redirect"])
    return True


def connected() -> bool:
    return bool(_token.get("access_token")) and (time.time() < _token.get("expires_at", 0) or bool(_token.get("refresh_token")))


def disconnect():
    with _lock:
        _token.clear()


# ---------------- MCP (streamable HTTP, JSON-RPC) ----------------
class _Session:
    def __init__(self):
        self.sid, self.n = None, 0

    def _post(self, msg: dict, retry: bool = True) -> dict | None:
        if time.time() >= _token.get("expires_at", 0) and not _refresh():
            raise LinkError("Your Upstox login has expired. Click “Fetch my portfolio” to log in again.")
        h = {"Authorization": f"Bearer {_token['access_token']}", "Content-Type": "application/json",
             "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL}
        if self.sid:
            h["Mcp-Session-Id"] = self.sid
        r = requests.post(MCP_URL, json=msg, headers=h, timeout=60)
        if r.status_code == 401 and retry and _refresh():
            return self._post(msg, retry=False)
        if r.status_code == 401:
            disconnect()
            raise LinkError("Upstox ended the session. Click “Fetch my portfolio” to log in again.")
        if r.status_code >= 400:
            raise LinkError(f"Upstox MCP error {r.status_code}")
        self.sid = r.headers.get("Mcp-Session-Id") or self.sid
        if "id" not in msg or not r.content:
            return None
        if "text/event-stream" in r.headers.get("Content-Type", ""):
            for line in r.text.splitlines():
                if line.startswith("data:"):
                    try:
                        m = json.loads(line[5:].strip())
                    except ValueError:
                        continue
                    if m.get("id") == msg["id"]:
                        return m
            raise LinkError("No reply from the Upstox MCP server")
        return r.json()

    def call(self, method: str, params: dict | None = None) -> dict:
        self.n += 1
        m = self._post(dict(jsonrpc="2.0", id=self.n, method=method, params=params or {}))
        if m.get("error"):
            raise LinkError(f"Upstox MCP: {m['error'].get('message', 'error')}")
        return m.get("result") or {}

    def notify(self, method: str):
        self._post(dict(jsonrpc="2.0", method=method))


def _payload(result: dict):
    """A tool result -> JSON data (structured content, or JSON inside the text), else the text itself."""
    if result.get("structuredContent") is not None:
        v = result["structuredContent"]
    else:
        text = "\n".join(c.get("text", "") for c in result.get("content") or [] if c.get("type") == "text")
        try:
            v = json.loads(text)
        except ValueError:
            m = re.search(r"(\{.*\}|\[.*\])", text, re.S)
            try:
                v = json.loads(m.group(1)) if m else text
            except ValueError:
                v = text
    while isinstance(v, dict) and len(v) <= 3 and isinstance(v.get("data", v.get("result")), (list, dict)):
        v = v.get("data", v.get("result"))                   # {"status": "success", "data": [...]}
    return v


def fetch() -> dict:
    """Call the read-only tools and save a snapshot. Returns the snapshot."""
    if not connected():
        raise LinkError("Not logged in to Upstox")
    s = _Session()
    s.call("initialize", dict(protocolVersion=PROTOCOL, capabilities={}, clientInfo=dict(name="trader-web", version="1")))
    s.notify("notifications/initialized")
    tools = s.call("tools/list").get("tools") or []
    names = [t["name"] for t in tools]
    got, used = {}, {}
    for kind, rx in WANT.items():
        for t in tools:
            req = (t.get("inputSchema") or {}).get("required") or []
            if rx.search(t["name"]) and not SKIP.search(t["name"]) and not req and not (kind != "mf" and WANT["mf"].search(t["name"])):
                try:
                    got[kind] = _payload(s.call("tools/call", dict(name=t["name"], arguments={})))
                    used[kind] = t["name"]
                    break
                except LinkError as e:
                    log.warning("upstox tool %s: %s", t["name"], e)
    log.info("upstox mcp tools: %s; used %s", names, used)
    snap = dict(at=dt.datetime.now().isoformat(timespec="seconds"), tools=names, used=used,
                holdings=normalize_holdings(got.get("holdings")), positions=normalize_positions(got.get("positions")),
                funds=_funds(got.get("funds")), mf=normalize_mf(got.get("mf")),
                raw_note=None if isinstance(got.get("holdings"), (list, dict)) or "holdings" not in got else "Holdings came back as text, not data")
    with engine.db() as con:
        con.execute("INSERT INTO kv VALUES ('upstox_snapshot', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (json.dumps(snap),))
    return snap


def snapshot() -> dict | None:
    v = engine.kv_get("upstox_snapshot")
    return json.loads(v) if v else None


def forget():
    disconnect()
    with engine.db() as con:
        con.execute("DELETE FROM kv WHERE k='upstox_snapshot'")


# ---------------- normalising Upstox payloads ----------------
def _rows(v) -> list[dict]:
    if isinstance(v, list):
        return [x for x in v if isinstance(x, dict)]
    if isinstance(v, dict):
        for k in ("holdings", "positions", "data", "items", "result"):
            if isinstance(v.get(k), list):
                return [x for x in v[k] if isinstance(x, dict)]
    return []


def _f(x, *names, default=None):
    """First present field among several spellings (snake_case / camelCase)."""
    for n in names:
        for k in (n, re.sub(r"_(\w)", lambda m: m.group(1).upper(), n)):
            if k in x and x[k] not in (None, ""):
                return x[k]
    return default


def _num(v) -> float | None:
    try:
        return float(str(v).replace(",", "")) if v not in (None, "") else None
    except ValueError:
        return None


def normalize_holdings(v) -> list[dict]:
    out = []
    for x in _rows(v):
        qty = _num(_f(x, "quantity", "qty", "holding_quantity")) or 0
        avg, ltp = _num(_f(x, "average_price", "avg_price", "buy_avg")), _num(_f(x, "last_price", "ltp"))
        close = _num(_f(x, "close_price", "previous_close", "prev_close"))
        isin = _f(x, "isin")
        exch = str(_f(x, "exchange", default="NSE")).upper()
        key = _f(x, "instrument_token", "instrument_key")
        if not key and isin:
            key = f"{'BSE' if exch.startswith('BSE') else 'NSE'}_EQ|{isin}"
        if not qty:
            continue
        out.append(dict(symbol=str(_f(x, "trading_symbol", "tradingsymbol", "symbol", default=isin or "?")).replace("-EQ", ""),
                        name=_f(x, "company_name", "name", default=""), isin=isin, exchange=exch, key=key, qty=qty, avg=avg, ltp=ltp, close=close,
                        pnl=_num(_f(x, "pnl")), day_change_pct=_num(_f(x, "day_change_percentage"))))
    return out


def normalize_positions(v) -> list[dict]:
    out = []
    for x in _rows(v):
        qty = _num(_f(x, "quantity", "net_quantity", "qty")) or 0
        if not qty:
            continue
        out.append(dict(symbol=_f(x, "trading_symbol", "tradingsymbol", "symbol", default="?"), product=_f(x, "product", default=""),
                        exchange=_f(x, "exchange", default=""), key=_f(x, "instrument_token", "instrument_key"), qty=qty,
                        avg=_num(_f(x, "average_price", "buy_price", "avg_price")), ltp=_num(_f(x, "last_price", "ltp")),
                        pnl=_num(_f(x, "pnl", "unrealised", "m2m")), multiplier=_num(_f(x, "multiplier", default=1)) or 1))
    return out


def normalize_mf(v) -> list[dict]:
    out = []
    for x in _rows(v):
        units = _num(_f(x, "quantity", "units", "balance_units"))
        nav, avg = _num(_f(x, "last_price", "nav", "current_nav")), _num(_f(x, "average_price", "avg_nav", "average_nav"))
        if not units:
            continue
        out.append(dict(name=_f(x, "fund", "scheme_name", "fund_name", "tradingsymbol", "trading_symbol", default="?"), units=units, nav=nav, avg=avg,
                        value=units * nav if nav else None, invested=units * avg if avg else None))
    return out


def _funds(v) -> dict | None:
    if not isinstance(v, dict):
        return None
    eq = v.get("equity") if isinstance(v.get("equity"), dict) else v
    avail, used = _num(_f(eq, "available_margin", "available", "net")), _num(_f(eq, "used_margin", "utilised", "used"))
    return dict(available=avail, used=used) if avail is not None or used is not None else None
