"""Paper trading: order placement (stock / futures / options, same rules as the Streamlit order pad), portfolio,
order book and history. Everything goes to the paper engine; nothing is ever sent to Upstox."""
from __future__ import annotations

import datetime as dt
import math

import pandas as pd

import engine
from api import analysis, instruments as ins, live


class OrderError(ValueError):
    pass


def _clean(d: dict) -> dict:
    return {k: (None if isinstance(v, float) and (math.isnan(v) or math.isinf(v)) else v) for k, v in d.items()}


# ---------------- order pad data ----------------
def pad(symbol: str) -> dict:
    r = ins.row(symbol)
    if not r:
        raise OrderError(f"Unknown instrument {symbol}")
    rt = ins.root(symbol, r["segment"])
    futs = ins.futures_list()[ins.SEG_FUT[r["segment"]]].get(rt, [])
    kinds = (["EQ"] if r["segment"] == "Stock" else []) + (["FUT"] if futs else []) + \
        (["OPT"] if (r["segment"] != "Stock" or r["fno"]) else [])
    q = live.quotes([r["key"]]).get(r["key"], {})
    okey = ins.option_key(r)
    exps = [e.isoformat() for e in ins.expiries(okey)[:6]] if "OPT" in kinds else []
    sig = analysis.daily_signal(r["key"])
    ok, why = live.can_trade(r["key"])
    return dict(
        **r, root=rt, quote=q, kinds=kinds, option_key=okey, expiries=exps, plan=sig.get("plan"),
        futures=[dict(key=c["key"], symbol=c["symbol"], expiry=c["expiry"].isoformat(), lot=c["lot"], mult=c["mult"],
                      label=["Current", "Next", "Far"][i]) for i, c in enumerate(futs)],
        can_trade=ok, closed_msg=why)


def option_chain(key: str, expiry: str) -> dict:
    exp = dt.date.fromisoformat(expiry)
    spot, rows = ins.chain(key, exp)
    lot = ins.market.lot_size(key)
    out = []
    for r in rows:
        rec = {"strike": r["strike"]}
        for s in ("CE", "PE"):
            o = r.get(s) or {}
            rec[s] = _clean({k: o.get(k) for k in ("key", "ltp", "bid", "ask", "iv", "delta", "theta", "oi")})
        out.append(rec)
    atm = min(range(len(out)), key=lambda i: abs(out[i]["strike"] - spot)) if out else None
    first = next((x[s]["key"] for x in out for s in ("CE", "PE") if x[s].get("key")), "")
    return dict(spot=spot, lot=lot, mult=ins.contract_mult(first), rows=out, atm=atm)


# ---------------- placement ----------------
def place(o: dict) -> dict:
    """o: kind EQ|FUT|OPT, symbol, side BUY|SELL, product, order_type MARKET|LIMIT, limit_price, and
    EQ: qty, sl, target (prices) · FUT: contract_key, lots, sl / target (prices; or sl_pts, tg_pts) · OPT: expiry,
    strike, opt, lots, sl / target (premium prices; or sl_pct, tg_pct)."""
    r = ins.row(o["symbol"])
    if not r:
        raise OrderError("Unknown instrument")
    kind, side = o["kind"], o.get("side", "BUY")
    d = 1 if side == "BUY" else -1
    otype = o.get("order_type") or "MARKET"
    limit = float(o["limit_price"]) if otype == "LIMIT" and o.get("limit_price") else None
    rt = ins.root(r["symbol"], r["segment"])

    if kind == "EQ":
        if side == "SELL":
            raise OrderError("Short selling shares isn't supported in paper trading. Use Futures → SELL to go short.")
        product = o.get("product") or "CNC"
        _check_open(r["key"])
        q = live.quotes([r["key"]], fresh=True).get(r["key"]) or {}
        inst = dict(instrument_key=r["key"], symbol=f"{r['symbol']} (EQ)", underlying=r["symbol"], expiry=None,
                    strike=None, opt_type="EQ", lot_size=1)
        return engine.place_order(inst, int(o["qty"]), otype, q, "BUY", limit_price=limit, sl=o.get("sl") or None,
                                  target=o.get("target") or None, product=product, source="web")

    if kind == "FUT":
        cons = ins.futures_list()[ins.SEG_FUT[r["segment"]]].get(rt, [])
        con = next((c for c in cons if c["key"] == o.get("contract_key")), None)
        if not con:
            raise OrderError("Futures contract not found")
        product = o.get("product") or "MIS"
        _check_open(con["key"])
        q = live.quotes([con["key"]], fresh=True).get(con["key"]) or {}
        touch = (q.get("ask") if d > 0 else q.get("bid")) or q.get("ltp")
        ref = touch if otype == "MARKET" else limit
        if not ref:
            raise OrderError("No price available for this contract")
        sl_pts, tg_pts = float(o.get("sl_pts") or 0), float(o.get("tg_pts") or 0)
        sl = _price(o.get("sl")) or (round(ref - d * sl_pts, 2) if sl_pts else None)
        tg = _price(o.get("target")) or (round(ref + d * tg_pts, 2) if tg_pts else None)
        _check_levels(d, ref, sl, tg)
        inst = dict(instrument_key=con["key"], symbol=con["symbol"], underlying=rt, expiry=con["expiry"].isoformat(),
                    strike=None, opt_type="FUT", lot_size=con["lot"], mult=con["mult"])
        return engine.place_order(inst, int(o["lots"]), otype, q, side, limit_price=limit, sl=sl, target=tg, product=product,
                                  margin_per_lot=ins.fut_margin(con["key"], con["lot"], product, side), source="web")

    if kind == "OPT":
        if side == "SELL":
            raise OrderError("Option writing isn't supported yet. Buy a put (PE) for a bearish view.")
        okey = ins.option_key(r)
        exp = dt.date.fromisoformat(o["expiry"])
        spot, rows = ins.market.option_chain(okey, exp)
        leg = next((x[o["opt"]] for x in rows if float(x["strike"]) == float(o["strike"])), None)
        if not leg or not leg.get("key"):
            raise OrderError("Strike not found in the option chain")
        _check_open(okey)
        lot = ins.market.lot_size(okey)
        q = live.quotes([leg["key"]], fresh=True).get(leg["key"]) or {"ask": leg.get("ask"), "ltp": leg.get("ltp")}
        fill = q.get("ask") or q.get("ltp")
        if not fill:
            raise OrderError("No price available for this option")
        sl_pct, tg_pct = float(o.get("sl_pct") or 0), float(o.get("tg_pct") or 0)
        sl = _price(o.get("sl")) or (round(fill * (1 - sl_pct / 100), 2) if sl_pct else None)
        tg = _price(o.get("target")) or (round(fill * (1 + tg_pct / 100), 2) if tg_pct else None)
        _check_levels(1, fill, sl, tg, what="premium")
        sym = f"{rt} {float(o['strike']):,.0f} {o['opt']} {exp:%d %b %y}".upper()
        inst = dict(instrument_key=leg["key"], symbol=sym, underlying=rt, expiry=exp.isoformat(),
                    strike=float(o["strike"]), opt_type=o["opt"], lot_size=lot, mult=ins.contract_mult(leg["key"]))
        return engine.place_order(inst, int(o["lots"]), "MARKET", q, "BUY", sl=sl, target=tg,
                                  product=o.get("product") or "MIS", source="web")
    raise OrderError("Unknown order kind")


def _price(x) -> float | None:
    try:
        v = round(float(x), 2)
        return v if v > 0 else None
    except (TypeError, ValueError):
        return None


def _check_levels(d: int, ref: float, sl: float | None, tg: float | None, what: str = "price"):
    """A stop on the losing side of the entry and a target on the winning side (d=+1 long, -1 short)."""
    side = "buy" if d > 0 else "sell"
    if sl is not None and d * (ref - sl) <= 0:
        raise OrderError(f"Stop-loss {sl:,.2f} must be {'below' if d > 0 else 'above'} the entry {what} ({ref:,.2f}) for a {side}.")
    if tg is not None and d * (tg - ref) <= 0:
        raise OrderError(f"Target {tg:,.2f} must be {'above' if d > 0 else 'below'} the entry {what} ({ref:,.2f}) for a {side}.")


def _check_open(key: str):
    ok, why = live.can_trade(key)
    if not ok:
        raise OrderError(why)


# ---------------- portfolio ----------------
def _pos_view(p: dict, q: dict | None) -> dict:
    ltp = (q or {}).get("ltp") or p.get("last_price") or p["entry_price"]
    d = int(p.get("direction") or 1)
    pnl = engine.unrealised(p, ltp) - (p.get("charges") or 0)
    margin = engine._margin(p)
    prev = (q or {}).get("prev_close")
    return _clean(dict(
        id=p["id"], key=p["instrument_key"], symbol=p["symbol"], underlying=p.get("underlying"), kind=engine.kind_of(
            p["instrument_key"], p.get("opt_type")), opt_type=p.get("opt_type"), product=p.get("product") or "MIS",
        side="LONG" if d > 0 else "SHORT", direction=d, qty=p["qty"], lot_size=p["lot_size"],
        lots=p["qty"] // max(1, p["lot_size"]), avg=p["entry_price"], ltp=ltp, mult=p.get("mult") or 1,
        sl=p.get("sl"), target=p.get("target"), trail_pct=p.get("trail_pct"), trail_armed=bool(p.get("trail_armed")),
        margin=margin, charges=p.get("charges") or 0, pnl=pnl, pnl_pct=100 * pnl / margin if margin else None,
        day_chg_pct=(ltp / prev - 1) * 100 if prev else None, entry_at=p["entry_at"], expiry=p.get("expiry"),
        buys=p.get("buys") or 1))


def portfolio() -> dict:
    pos = engine.open_positions()
    q = live.quotes([p["instrument_key"] for p in pos]) if pos else {}
    views = [_pos_view(p, q.get(p["instrument_key"])) for p in pos]
    a = engine.account()
    unreal = sum(engine.unrealised(p, (q.get(p["instrument_key"]) or {}).get("ltp") or p.get("last_price")
                                   or p["entry_price"]) for p in pos)
    today = dt.date.today().isoformat()
    booked_today = sum(p["pnl"] or 0 for p in engine.closed_positions() if (p.get("exit_at") or "")[:10] == today)
    acct = dict(initial=a["initial_capital"], cash=a["cash"], available=a["available"], margin_used=a["invested"],
                blocked=a["blocked"], unrealised=unreal, realised=a["realised"], booked_today=booked_today,
                equity=a["cash"] + a["invested"] + unreal, open_pnl=sum(v["pnl"] or 0 for v in views))
    acct["total_return_pct"] = 100 * (acct["equity"] / acct["initial"] - 1) if acct["initial"] else None
    return dict(account=_clean(acct), positions=views,
                pending=[_clean(o) for o in engine.orders("PENDING")])


def exit_position(pid: int) -> dict:
    p = next((x for x in engine.open_positions() if x["id"] == pid), None)
    if not p:
        raise OrderError("Position not found or already closed")
    q = live.quotes([p["instrument_key"]], fresh=True).get(p["instrument_key"]) or {}
    d = int(p.get("direction") or 1)
    px = (q.get("bid") if d > 0 else q.get("ask")) or q.get("ltp") or p.get("last_price")
    if not px:
        raise OrderError("No price available to exit at")
    if not engine.exit_position(pid, float(px), "MANUAL"):
        raise OrderError("Position was already closed")
    live.add_event(f"Exited {p['symbol']} @ {px:.2f}", link="portfolio")
    return dict(ok=True, price=px)


def _open(pid: int) -> dict:
    p = next((x for x in engine.open_positions() if x["id"] == pid), None)
    if not p:
        raise OrderError("Position not found or already closed")
    if p.get("strategy_id"):
        raise OrderError("This is a strategy leg: adjust it from Strategies, so the strategy stays consistent.")
    return p


def add_to_position(pid: int, lots: int) -> dict:
    """Buy (or, for a short, sell) more of the same contract and product: the engine averages it into the position."""
    p = _open(pid)
    lots = int(lots)
    if lots < 1:
        raise OrderError("Add at least 1 lot" if p["lot_size"] > 1 else "Add at least 1 share")
    key, d = p["instrument_key"], int(p.get("direction") or 1)
    _check_open(key)
    kind = engine.kind_of(key, p.get("opt_type"))
    side = "BUY" if d > 0 else "SELL"
    product = p.get("product") or "MIS"
    margin_per_lot = None
    if kind == "FUT":
        margin_per_lot = ins.fut_margin(key, p["lot_size"], product, side)
    elif d < 0:                                   # a written option: same margin per lot as the position carries
        margin_per_lot = engine._margin(p) / max(1, p["qty"] // p["lot_size"])
    q = live.quotes([key], fresh=True).get(key) or {}
    inst = dict(instrument_key=key, symbol=p["symbol"], underlying=p.get("underlying"), expiry=p.get("expiry"),
                strike=p.get("strike"), opt_type=p.get("opt_type"), lot_size=p["lot_size"], mult=p.get("mult") or 1.0)
    o = engine.place_order(inst, lots, "MARKET", q, side, product=product, margin_per_lot=margin_per_lot, source="web",
                           note="added from Portfolio")
    if o.get("status") == "REJECTED":
        raise OrderError(o.get("note") or "Order rejected")
    unit = "lot" if p["lot_size"] > 1 else "share"
    live.add_event(f"Added {lots} {unit}{'s' if lots > 1 else ''} to {p['symbol']} @ {o.get('fill_price', 0):.2f}", link="portfolio")
    return dict(ok=True, price=o.get("fill_price"), lots=lots)


def reduce_position(pid: int, qty: int) -> dict:
    """Partial exit: close `qty` (units; whole lots for F&O) at the bid (long) / ask (short)."""
    p = _open(pid)
    qty = int(qty)
    if qty <= 0:
        raise OrderError("Choose how much to exit")
    if p["lot_size"] > 1 and qty % p["lot_size"]:
        raise OrderError(f"Exit whole lots: multiples of {p['lot_size']}")
    _check_open(p["instrument_key"])
    q = live.quotes([p["instrument_key"]], fresh=True).get(p["instrument_key"]) or {}
    d = int(p.get("direction") or 1)
    px = (q.get("bid") if d > 0 else q.get("ask")) or q.get("ltp") or p.get("last_price")
    if not px:
        raise OrderError("No price available to exit at")
    r = engine.partial_exit(pid, qty, float(px), "PARTIAL" if qty < p["qty"] else "MANUAL")
    if r is None:
        raise OrderError("Position was already closed")
    unit = "lot" if p["lot_size"] > 1 else "share"
    n = min(qty, p["qty"]) // (p["lot_size"] if p["lot_size"] > 1 else 1)
    live.add_event(f"Exited {n} {unit}{'s' if n > 1 else ''} of {p['symbol']} @ {px:.2f}", link="portfolio")
    return dict(ok=True, price=px, **{k: v for k, v in r.items() if k != "pnl"}, pnl=r.get("pnl"))


INDEX_ROOTS = {"NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "SENSEX", "BANKEX", "SENSEX50",
               "NIFTY 50", "BANK NIFTY", "FIN NIFTY", "MIDCAP NIFTY", "MIDCAP SELECT", "NIFTY NEXT 50"}
CATEGORIES = ("Stocks", "Stock futures", "Stock options", "Index futures", "Index options", "Commodity futures", "Commodity options")


def category(p: dict) -> str:
    """Stocks / Stock|Index|Commodity futures / options, from the instrument key, option type and underlying."""
    key, kind = str(p["instrument_key"]), engine.kind_of(p["instrument_key"], p.get("opt_type"))
    if kind == "EQ":
        return "Stocks"
    what = "futures" if kind == "FUT" else "options"
    if key.startswith("MCX"):
        return f"Commodity {what}"
    root = str(p.get("underlying") or "").upper().strip() or str(p.get("symbol") or "").upper().split(" ")[0]
    return f"Index {what}" if root in INDEX_ROOTS else f"Stock {what}"


def _perf(pnls: list[float], charges: list[float]) -> dict:
    wins, losses = [x for x in pnls if x > 0], [x for x in pnls if x <= 0]
    return dict(trades=len(pnls), net=sum(pnls), win_rate=100 * len(wins) / len(pnls) if pnls else None,
                avg_win=sum(wins) / len(wins) if wins else None, avg_loss=sum(losses) / len(losses) if losses else None,
                best=max(pnls) if pnls else None, worst=min(pnls) if pnls else None, charges=sum(charges),
                profit_factor=sum(wins) / -sum(losses) if losses and sum(losses) < 0 else None)


def history() -> dict:
    closed = engine.closed_positions()
    rows = []
    for p in reversed(closed):
        rows.append(_clean(dict(
            id=p["id"], symbol=p["symbol"], kind=engine.kind_of(p["instrument_key"], p.get("opt_type")), category=category(p),
            side="LONG" if int(p.get("direction") or 1) > 0 else "SHORT", product=p.get("product") or "MIS",
            qty=p["qty"], entry=p["entry_price"], exit=p["exit_price"], entry_at=p["entry_at"], exit_at=p["exit_at"],
            reason=p["exit_reason"], charges=p["charges"], pnl=p["pnl"],
            pnl_pct=100 * (p["pnl"] or 0) / engine._margin(p) if engine._margin(p) else None)))
    daily = []
    if closed:
        df = pd.DataFrame(closed)
        df["day"] = df.exit_at.str[:10]
        g = df.groupby("day").agg(pnl=("pnl", "sum"), trades=("id", "count"),
                                  wins=("pnl", lambda s: int((s > 0).sum()))).reset_index()
        g["cum"] = g.pnl.cumsum()
        daily = [_clean(dict(day=r.day, pnl=float(r.pnl), trades=int(r.trades), wins=int(r.wins), cum=float(r.cum)))
                 for r in g.itertuples()]
    pnls = [p["pnl"] or 0 for p in closed]
    stats = _perf(pnls, [p["charges"] or 0 for p in closed])
    groups: dict[str, list[dict]] = {}
    for p in closed:
        groups.setdefault(category(p), []).append(p)
    by_category = [_clean(dict(category=c, **_perf([p["pnl"] or 0 for p in groups[c]], [p["charges"] or 0 for p in groups[c]])))
                   for c in CATEGORIES if c in groups]
    return dict(trades=rows, daily=daily, stats=_clean(stats), by_category=by_category)
