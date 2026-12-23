"""FastAPI server for the trading web app: JSON API under /api, live prices over /ws, and the built React app at /.

Run locally (from backend/):  .venv/bin/uvicorn api.main:app --port 8000 --reload
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import pathlib
import threading
import time
from collections import deque
from contextlib import asynccontextmanager

from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

import engine
import market
from api import ai_review, futures_live, mcx_options, options_ideas, review, swing_track, upstox_link
from api import adjust, analysis, auth, ideas, instruments as ins, live, scanner_api, strategy, trading, trending_oi
from scanner import data, entries, futures, swing

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
os.environ.setdefault("TZ", "Asia/Kolkata")
time.tzset()
DIST = pathlib.Path(os.environ.get("FRONTEND_DIST") or pathlib.Path(__file__).resolve().parents[2] / "frontend" / "dist")
WATCH_DEFAULT = ["NIFTY 50", "BANK NIFTY", "SENSEX", "RELIANCE", "HDFCBANK", "INFY", "CRUDEOIL", "NATURALGAS"]


@asynccontextmanager
async def lifespan(_app):
    live.start()
    yield


app = FastAPI(title="TradeLab", lifespan=lifespan, docs_url=None, redoc_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1000)


@app.get("/api/health", include_in_schema=False)
async def health():                     # async: answered on the event loop, not queued behind busy worker threads
    return dict(ok=True)


# ---------------- auth ----------------
def _authed(token: str | None) -> bool:
    if not auth.configured():
        return os.environ.get("ALLOW_OPEN") == "1"          # never run open unless explicitly asked (local testing)
    return auth.check_token(token) is not None


def require(request: Request):
    if not _authed(request.cookies.get(auth.COOKIE)):
        raise HTTPException(401, "Sign in required")


_NOT_FALSE = lambda v: v.strip().lower() not in ("", "0", "false", "f", "no", "n", "off")


def require_read(request: Request):
    """The signed-in browser, or a scan with the read-only SCAN_TOKEN (GET only). Put this only on routes that read
    market data. A scan may not ask for a recompute (force) or a fresh fetch (refresh): those stay with the browser."""
    request.state.scan = False
    if _authed(request.cookies.get(auth.COOKIE)):
        return
    if request.method != "GET" or not auth.check_scan_token(request.headers.get("authorization")):
        raise HTTPException(401, "Sign in required")
    if any(_NOT_FALSE(request.query_params[p]) for p in ("force", "refresh") if p in request.query_params):
        raise HTTPException(403, "force/refresh need a signed-in session")
    request.state.scan = True


# Unauthenticated callers (the scheduled scans, which can't hold the token) may read /api/options only, rate-limited:
# per caller address, and in total, since each new symbol/expiry spends Upstox API quota on the free server.
ANON_PER_IP, ANON_TOTAL, ANON_WINDOW, ANON_MAX_IPS = 30, 120, 60.0, 5000
_anon_lock = threading.Lock()
_anon_ip: dict[str, deque] = {}
_anon_all: deque = deque()


def _client_ip(request: Request) -> str:
    """The caller's address: the first X-Forwarded-For entry (Render's proxy sits in front), else the socket peer.
    A caller can forge that header, so the per-address limit is only fairness; the total limit is the real cap."""
    fwd = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    return fwd or (request.client.host if request.client else "?")


def _anon_allowed(ip: str, now: float | None = None) -> float:
    """0 if this anonymous call may go ahead (and records it), else the seconds to wait."""
    now = time.monotonic() if now is None else now
    cut = now - ANON_WINDOW
    with _anon_lock:
        while _anon_all and _anon_all[0] <= cut:
            _anon_all.popleft()
        q = _anon_ip.get(ip)
        if q is not None:
            while q and q[0] <= cut:
                q.popleft()
        if len(_anon_ip) >= ANON_MAX_IPS:                         # keep the table small: drop idle addresses
            for k in [k for k, v in _anon_ip.items() if not v or v[-1] <= cut]:
                del _anon_ip[k]
        if len(_anon_all) >= ANON_TOTAL:
            return _anon_all[0] + ANON_WINDOW - now
        if q is not None and len(q) >= ANON_PER_IP:
            return q[0] + ANON_WINDOW - now
        if q is None:
            if len(_anon_ip) >= ANON_MAX_IPS:
                return ANON_WINDOW
            q = _anon_ip[ip] = deque()
        q.append(now)
        _anon_all.append(now)
        return 0.0


def read_or_anon(request: Request):
    """/api/options only: the browser or the scan token as before (no limit), or no credentials at all (rate-limited).
    A wrong token is still refused, so a misconfigured scan finds out instead of quietly going anonymous."""
    request.state.scan = False
    if _authed(request.cookies.get(auth.COOKIE)):
        return
    if request.method != "GET":
        raise HTTPException(401, "Sign in required")
    if request.headers.get("authorization"):
        require_read(request)
        return
    wait = _anon_allowed(_client_ip(request))
    if wait:
        raise HTTPException(429, "Too many requests without sign-in; slow down.",
                            headers={"Retry-After": str(max(1, int(wait + 0.999)))})
    request.state.scan = True


@app.post("/api/login")
def login(request: Request, response: Response, body: dict = Body(...)):
    wait = auth.locked_for()
    if wait:
        raise HTTPException(429, f"Too many failed attempts. Try again in {wait // 60 + 1} min.")
    if not auth.check_login(body.get("username", ""), body.get("password", "")):
        auth.record_fail()
        time.sleep(1)
        raise HTTPException(401, "Wrong username or password.")
    token, exp = auth.make_token(body["username"].strip())
    https = request.headers.get("x-forwarded-proto", request.url.scheme) == "https"
    # SameSite=None (HTTPS only) so the cookie also works when Hugging Face shows the app inside its own page
    response.set_cookie(auth.COOKIE, token, expires=int(exp), httponly=True, secure=https,
                        samesite="none" if https else "lax", path="/")
    return dict(ok=True, expires=exp)


@app.post("/api/logout")
def logout(request: Request, response: Response):
    https = request.headers.get("x-forwarded-proto", request.url.scheme) == "https"
    response.delete_cookie(auth.COOKIE, path="/", secure=https, samesite="none" if https else "lax")
    return dict(ok=True)


@app.get("/api/me")
def me(request: Request):
    exp = auth.check_token(request.cookies.get(auth.COOKIE))
    if not _authed(request.cookies.get(auth.COOKIE)):
        return dict(authed=False, configured=auth.configured())
    return dict(authed=True, user=market.env_value("APP_USER") or "you", expires=exp)


# ---------------- market data ----------------
@app.get("/api/instruments", dependencies=[Depends(require_read)])
def instruments():
    u = ins.uni()
    return [dict(symbol=r.symbol, name=r.name, segment=r.segment, key=r.key, fno=bool(r.fno)) for r in u.itertuples()]


@app.get("/api/quotes", dependencies=[Depends(require_read)])
def quotes(keys: str):
    return live.quotes(keys.split(","))


@app.get("/api/analyze", dependencies=[Depends(require)])
def analyze(symbol: str, tf: str = "D"):
    r = ins.row(symbol)
    if not r:
        raise HTTPException(404, "Unknown instrument")
    if tf not in analysis.TFS:
        raise HTTPException(400, "Unknown timeframe")
    out = analysis.analyze(r["key"], tf)
    out["instrument"] = r
    return out


@app.get("/api/status", dependencies=[Depends(require)])
def status():
    return dict(feed=live.feed_status(), nse_open=market.market_open("NSE"), mcx_open=market.market_open("MCX"),
                api_used_min=data.LIMIT.used(60), api_used_30m=data.LIMIT.used(1800), budget_ok=data.LIMIT.budget_ok())


# ---------------- watchlist ----------------
def _watchlist() -> list[str]:
    try:
        wl = json.loads(engine.kv_get("watchlist") or "null")
    except ValueError:
        wl = None
    return wl if isinstance(wl, list) else list(WATCH_DEFAULT)


@app.get("/api/watchlist", dependencies=[Depends(require)])
def watchlist():
    rows = [ins.row(s) for s in _watchlist()]
    return [r for r in rows if r]


@app.put("/api/watchlist", dependencies=[Depends(require)])
def save_watchlist(symbols: list[str] = Body(...)):
    valid = [s for s in dict.fromkeys(symbols) if ins.row(s)][:100]
    engine.kv_set("watchlist", json.dumps(valid))
    return watchlist()


@app.get("/api/watchlist/signals", dependencies=[Depends(require)])
def watchlist_signals():
    rows = [r for r in (ins.row(s) for s in _watchlist()) if r]
    intra = analysis.intraday_scores([r["key"] for r in rows])
    out = {}
    for r in rows:
        d = analysis.daily_signal(r["key"])
        i = intra.get(r["key"], {})
        out[r["symbol"]] = dict(D=d["D"], H1=i.get("1h"), M15=i.get("15m"))
    return out


# ---------------- trading ----------------
def _err(e: Exception):
    raise HTTPException(400, str(e))


@app.get("/api/orderpad", dependencies=[Depends(require)])
def orderpad(symbol: str):
    try:
        return trading.pad(symbol)
    except trading.OrderError as e:
        _err(e)


@app.get("/api/chain", dependencies=[Depends(require_read)])
def chain(key: str, expiry: str):
    return trading.option_chain(key, expiry)


@app.get("/api/margin", dependencies=[Depends(require)])
def margin(key: str, lot: int, product: str, side: str):
    return dict(margin_per_lot=ins.fut_margin(key, lot, product, side))


@app.post("/api/orders", dependencies=[Depends(require)])
def place_order(body: dict = Body(...)):
    try:
        o = trading.place(body)
    except trading.OrderError as e:
        _err(e)
    if o["status"] == "FILLED":
        live.add_event(f"{'Bought' if o['side'] == 'BUY' else 'Sold'} {o['symbol']} × {o['qty']} @ {o['fill_price']:.2f}", link="portfolio")
    elif o["status"] == "PENDING":
        live.add_event(f"Limit {o['side']} {o['symbol']} × {o['qty']} @ {o['limit_price']:.2f} placed", link="orders")
    return o


# ---------------- strategy builder ----------------
@app.get("/api/strategy/chain", dependencies=[Depends(require_read)])
def strategy_chain(request: Request, symbol: str, expiry: str | None = None):
    try:
        out = strategy.chain(symbol, expiry)
    except trading.OrderError as e:
        _err(e)
    if request.state.scan:                                        # the paper positions are account data: not for scans
        out = {**out, "positions": []}
    return out


@app.get("/api/strategy/ideas", dependencies=[Depends(require)])
def strategy_ideas(symbol: str):
    try:
        return ideas.ideas(symbol)
    except (trading.OrderError, ValueError) as e:
        _err(e)


@app.get("/api/strategies", dependencies=[Depends(require)])
def my_strategies():
    return dict(open=adjust.overview(), closed=adjust.closed())


@app.post("/api/strategies/{sid}/adjust", dependencies=[Depends(require)])
def adjust_strategy(sid: int, body: dict = Body(...)):
    try:
        return adjust.apply(sid, body.get("actions") or [])
    except trading.OrderError as e:
        _err(e)


@app.post("/api/strategies/{sid}/exit", dependencies=[Depends(require)])
def exit_strategy(sid: int):
    try:
        return adjust.exit_all(sid)
    except trading.OrderError as e:
        _err(e)


@app.post("/api/strategy/margin", dependencies=[Depends(require)])
def strategy_margin(body: dict = Body(...)):
    try:
        return strategy.margin(body["symbol"], body.get("legs") or [], body.get("product") or "NRML")
    except trading.OrderError as e:
        _err(e)


@app.post("/api/strategy/place", dependencies=[Depends(require)])
def strategy_place(body: dict = Body(...)):
    try:
        return strategy.place(body)
    except trading.OrderError as e:
        _err(e)


@app.get("/api/portfolio", dependencies=[Depends(require)])
def portfolio():
    return trading.portfolio()


@app.get("/api/orders", dependencies=[Depends(require)])
def orders():
    return [trading._clean(o) for o in engine.orders()[:300]]


@app.delete("/api/orders/{oid}", dependencies=[Depends(require)])
def cancel(oid: int):
    engine.cancel_order(oid)
    return dict(ok=True)


@app.post("/api/positions/{pid}/exit", dependencies=[Depends(require)])
def exit_position(pid: int):
    try:
        return trading.exit_position(pid)
    except trading.OrderError as e:
        _err(e)


@app.post("/api/positions/{pid}/add", dependencies=[Depends(require)])
def add_to_position(pid: int, body: dict = Body(...)):
    try:
        return trading.add_to_position(pid, int(body.get("lots") or 0))
    except trading.OrderError as e:
        _err(e)


@app.post("/api/positions/{pid}/reduce", dependencies=[Depends(require)])
def reduce_position(pid: int, body: dict = Body(...)):
    try:
        return trading.reduce_position(pid, int(body.get("qty") or 0))
    except trading.OrderError as e:
        _err(e)


@app.patch("/api/positions/{pid}", dependencies=[Depends(require)])
def modify(pid: int, body: dict = Body(...)):
    engine.modify_position(pid, body.get("sl") or None, body.get("target") or None, body.get("trail_pct") or None)
    return dict(ok=True)


@app.get("/api/history", dependencies=[Depends(require)])
def history():
    return trading.history()


@app.get("/api/settings", dependencies=[Depends(require)])
def settings():
    return dict(square_off=live.setting("square_off"), allow_off_hours=live.setting("allow_off_hours"))


@app.put("/api/settings", dependencies=[Depends(require)])
def save_settings(body: dict = Body(...)):
    for k in ("square_off", "allow_off_hours"):
        if k in body:
            engine.kv_set(k, "1" if body[k] else "0")
    return settings()


BRAND_IMAGE_MAX = 600_000                      # characters of a data URL, about a 450 KB image


@app.get("/api/brand", dependencies=[Depends(require)])
def brand():
    """Optional personal header (Settings): a logo, a centre image and a word on either side. Kept in the paper database,
    so it stays with the account and out of the code."""
    try:
        return json.loads(engine.kv_get("brand") or "{}")
    except ValueError:
        return {}


@app.put("/api/brand", dependencies=[Depends(require)])
def save_brand(body: dict = Body(...)):
    out = {}
    for k, what in (("logo", "Logo"), ("center", "Centre image")):
        v = body.get(k)
        if not v:
            continue
        if not isinstance(v, str) or not v.startswith("data:image/"):
            raise HTTPException(400, f"{what}: choose an image file (PNG, JPG, SVG or WebP)")
        if len(v) > BRAND_IMAGE_MAX:
            raise HTTPException(400, f"{what} is too large: use an image under about 450 KB")
        out[k] = v
    for k in ("left", "right"):
        v = str(body.get(k) or "").strip()[:24]
        if v:
            out[k] = v
    engine.kv_set("brand", json.dumps(out))
    return out


@app.post("/api/account/reset", dependencies=[Depends(require)])
def reset(body: dict = Body(...)):
    cap = float(body.get("capital") or 0)
    if not 10_000 <= cap <= 100_000_000:
        raise HTTPException(400, "Capital must be between ₹10,000 and ₹10 crore")
    engine.reset(cap)
    live.add_event(f"Account reset to ₹{cap:,.0f}", link="portfolio")
    return trading.portfolio()


@app.get("/api/notifications", dependencies=[Depends(require)])
def notifications(limit: int = 30, before: int | None = None, unread: bool = False):
    return engine.notifications(max(1, min(limit, 100)), before, unread)


@app.post("/api/notifications/seen", dependencies=[Depends(require)])
def notifications_seen():
    engine.mark_seen()
    return dict(ok=True)


@app.post("/api/notifications/read", dependencies=[Depends(require)])
def notifications_read(body: dict = Body(default={})):
    engine.mark_read(body.get("id"))
    return dict(ok=True)


@app.get("/api/events", dependencies=[Depends(require)])
def events(since: int = 0):
    return live.events_since(since)


# ---------------- scanner / options / OI / news ----------------
def _bad(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/scan", dependencies=[Depends(require)])
def scan(seg: str = "Stock", intraday: bool = True, force: bool = False):
    return _bad(scanner_api.scan_payload, seg, intraday, force)


# ---------------- portfolio review (paper account + real Upstox holdings, read-only) ----------------
def _base_url(request: Request) -> str:
    """This app's public address, for the OAuth callback (Render terminates HTTPS in front of the app)."""
    import market
    pub = market.env_value("PUBLIC_URL")
    if pub:
        return pub.rstrip("/")
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}"


@app.get("/api/review/paper", dependencies=[Depends(require)])
def review_paper():
    return review.review()


@app.get("/api/upstox/status", dependencies=[Depends(require)])
def upstox_status():
    snap = upstox_link.snapshot()
    return dict(connected=upstox_link.connected(), snapshot_at=snap and snap.get("at"), tools=snap and snap.get("tools"))


@app.get("/api/upstox/login", dependencies=[Depends(require)])
def upstox_login(request: Request):
    try:
        return RedirectResponse(upstox_link.login_url(_base_url(request) + "/api/upstox/callback"), status_code=302)
    except Exception as e:                                            # never leave the user on a raw error page
        return RedirectResponse("/?upstox=" + _q(f"Couldn't start the Upstox login: {e}") + "#/portfolio", status_code=302)


def _q(s: str) -> str:
    from urllib.parse import quote
    return quote(s[:200], safe="")


@app.get("/api/upstox/callback", dependencies=[Depends(require)])
def upstox_callback(code: str | None = None, state: str | None = None, error: str | None = None, error_description: str | None = None):
    if error in ("invalid_client", "unauthorized_client"):
        upstox_link.forget_client()                                   # Upstox forgot this app: register again next time
    if error or not code or not state:
        return RedirectResponse("/?upstox=" + _q(error_description or error or "Login was cancelled") + "#/portfolio", status_code=302)
    try:
        upstox_link.finish_login(code, state)
        upstox_link.fetch()
        return RedirectResponse("/?upstox=ok#/portfolio", status_code=302)
    except Exception as e:
        return RedirectResponse("/?upstox=" + _q(str(e)) + "#/portfolio", status_code=302)


@app.post("/api/upstox/refresh", dependencies=[Depends(require)])
def upstox_refresh():
    if not upstox_link.connected():
        return dict(ok=False, need_login=True)
    try:
        upstox_link.fetch()
        return dict(ok=True)
    except upstox_link.LinkError as e:
        return dict(ok=False, need_login=not upstox_link.connected(), message=str(e))


@app.post("/api/upstox/forget", dependencies=[Depends(require)])
def upstox_forget():
    upstox_link.forget()
    return dict(ok=True)


@app.get("/api/ai/review", dependencies=[Depends(require)])
def ai_review_status():
    return entries._clean(ai_review.status())


@app.post("/api/ai/review", dependencies=[Depends(require)])
def ai_review_start():
    return entries._clean(_bad(ai_review.start))


@app.get("/api/review/upstox", dependencies=[Depends(require)])
def review_upstox():
    snap = upstox_link.snapshot()
    if not snap:
        return dict(empty=True, connected=upstox_link.connected())
    return {**review.holdings_review(snap), "connected": upstox_link.connected(), "tools": snap.get("tools"), "used": snap.get("used")}


@app.get("/api/swing", dependencies=[Depends(require)])
def swing_picks(force: bool = False):
    st = swing.state(force)
    res = st["result"]
    if res:
        act = swing_track.active()
        res = {**res, "picks": [dict(p, active=act.get(p["key"]) if act.get(p["key"], {}).get("signal_date") != res["signal_date"] else None)
                                for p in res["picks"]]}
    return dict(status="ready" if res else "loading", busy=st["busy"], progress=list(st["progress"]), error=st["error"],
                result=None if res is None else entries._clean({k: v for k, v in res.items() if k != "track"}))


@app.get("/api/futures", dependencies=[Depends(require)])
def futures_picks(force: bool = False):
    st = futures.state(force)
    res = st["result"]
    out = None
    if res:
        out = {k: v for k, v in res.items() if k != "track"}
        try:
            live_picks = futures_live.picks(res["asof"])
            out["picks"], out["removed"] = live_picks["picks"], live_picks["removed"]
        except Exception as e:                                         # quotes down: the plan still stands on spot levels
            logging.getLogger("futures").warning("futures live: %s", e)
            out["live_error"] = f"{type(e).__name__}"
        out["candidates"] = len(res["picks"])
    return dict(status="ready" if res else "loading", busy=st["busy"], progress=list(st["progress"]), error=st["error"],
                result=None if out is None else entries._clean(out))


@app.get("/api/options-ideas", dependencies=[Depends(require_read)])
def option_ideas(force: bool = False):
    """Stock option-buy ideas from the futures engine's signals; chains are fetched only here, for the top few."""
    st = futures.state(force)
    res = st["result"]
    out = None
    if res:
        try:
            out = options_ideas.picks(res["asof"])
        except Exception as e:
            logging.getLogger("options").warning("option ideas: %s", e)
            out = dict(rows=[], error=f"Option chains unavailable right now ({type(e).__name__}). Try again in a minute.")
        out = {**out, **{k: res[k] for k in ("asof", "signal_date", "universe", "chosen", "variants", "split", "history_from", "plan", "rules", "market")}}
    return dict(status="ready" if res else "loading", busy=st["busy"], progress=list(st["progress"]), error=st["error"],
                result=None if out is None else entries._clean(out))


@app.get("/api/mcx-options", dependencies=[Depends(require_read)])
def mcx_option_ideas(force: bool = False):
    """Crude oil / Natural gas option-buy ideas (signals on their futures; chains fetched only here, cached 5 min)."""
    if force:
        mcx_options.ideas.cache_clear()
    return entries._clean(_bad(mcx_options.ideas))


@app.get("/api/futures/history", dependencies=[Depends(require)])
def futures_history():
    res = futures.state()["result"]
    track = (res or {}).get("track", [])
    return entries._clean(dict(rows=track, stats=futures_live.track_stats(track), since=track[-1]["signal_date"] if track else None))


@app.get("/api/swing/history", dependencies=[Depends(require)])
def swing_history():
    return entries._clean(swing_track.history())


@app.get("/api/ideas/intraday", dependencies=[Depends(require)])
def intraday_ideas(force: bool = False):
    return entries.ideas(force)


@app.post("/api/scan/intraday", dependencies=[Depends(require)])
def scan_intraday(body: dict = Body(...)):
    return scanner_api.intraday_fill(body.get("seg", "Stock"), body.get("symbols") or [], bool(body.get("intraday", True)))


@app.get("/api/focus", dependencies=[Depends(require)])
def focus(intraday: bool = True):
    return scanner_api.focus(intraday)


@app.get("/api/options/symbols", dependencies=[Depends(require_read)])
def option_symbols(seg: str = "Index"):
    return scanner_api.option_symbols(seg)


@app.get("/api/options", dependencies=[Depends(read_or_anon)])
def options(symbol: str, expiry: str | None = None, width: int = 10):
    return _bad(scanner_api.options, symbol, expiry, max(4, min(width, 25)))


@app.get("/api/oichange", dependencies=[Depends(require)])
def oi_change(symbol: str, expiry: str | None = None, window: str = "Yesterday", width: int = 10):
    return _bad(scanner_api.oi_change, symbol, expiry, window, max(4, min(width, 25)))


@app.get("/api/trending-oi", dependencies=[Depends(require_read)])
def trending(symbol: str, expiry: str | None = None, day: str | None = None, interval: int = 10, width: int = 7,
             refresh: bool = False):
    if refresh:                                                   # the page's Refresh button: fetch the newest candles now
        _bad(trending_oi.refresh, symbol, expiry, day, width)
    return _bad(trending_oi.trending, symbol, expiry, day, interval, width)


@app.get("/api/news", dependencies=[Depends(require)])
def news(symbol: str | None = None):
    return scanner_api.news_items(symbol)


# ---------------- live prices over WebSocket ----------------
@app.websocket("/ws")
async def ws(sock: WebSocket):
    if not _authed(sock.cookies.get(auth.COOKIE)):
        await sock.close(code=4401)
        return
    await sock.accept()
    subs: set[str] = set(live.INDEX_KEYS.values())
    last: dict[str, tuple] = {}
    seq = live.last_seq()

    async def reader():
        nonlocal subs
        while True:
            msg = json.loads(await sock.receive_text())
            if "sub" in msg:
                subs = set(live.INDEX_KEYS.values()) | {k for k in msg["sub"] if isinstance(k, str)}
                subs = set(list(subs)[:600])
                last.clear()

    task = asyncio.create_task(reader())
    try:
        while not task.done():
            keys = list(subs)
            q = await asyncio.to_thread(live.quotes, keys)
            changed = {}
            for k, v in q.items():
                sig = (v.get("ltp"), v.get("bid"), v.get("ask"), v.get("prev_close"))
                if last.get(k) != sig:
                    last[k] = sig
                    changed[k] = v
            if changed:
                await sock.send_text(json.dumps(dict(t="q", d=changed), default=str))
            ev = live.events_since(seq)
            if ev:
                seq = ev[-1]["seq"]
                await sock.send_text(json.dumps(dict(t="ev", d=ev)))
            await asyncio.sleep(1.0)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        task.cancel()


# ---------------- the React app ----------------
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        f = DIST / path
        if path and f.is_file() and DIST in f.resolve().parents:
            return FileResponse(f, headers={"Cache-Control": "no-cache"})   # unhashed files (logo...): re-checked, so changes show
        return FileResponse(DIST / "index.html", headers={"Cache-Control": "no-cache"})
else:
    @app.get("/", include_in_schema=False)
    def root():
        return JSONResponse(dict(ok=True, note="Frontend not built yet: run `npm run build` in frontend/"))
