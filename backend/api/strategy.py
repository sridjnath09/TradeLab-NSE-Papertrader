"""Option strategy builder (Sensibull-style): a trimmed chain for picking legs, the exchange margin for a whole
basket (with the hedge benefit), and placing every leg as one paper basket. Payoff, Greeks and probability of
profit are computed in the browser from the prices and IVs sent here. Nothing is ever sent to Upstox as an order."""
from __future__ import annotations

import datetime as dt

import upstox_client

import engine
from api import instruments as ins, live, payoff
from api.trading import OrderError, _check_open, _clean

STRIKES_EACH_SIDE = 30
MAX_LEGS = 6


def _underlying(symbol: str) -> tuple[dict, str]:
    r = ins.row(symbol)
    if not r or not (r["segment"] != "Stock" or r["fno"]):
        raise OrderError(f"{symbol} has no listed options")
    return r, ins.option_key(r)


def chain(symbol: str, expiry: str | None) -> dict:
    r, key = _underlying(symbol)
    exps = ins.expiries(key)[:8]
    if not exps:
        raise OrderError("No options listed for this instrument")
    exp = dt.date.fromisoformat(expiry) if expiry and dt.date.fromisoformat(expiry) in exps else exps[0]
    spot, rows = ins.chain(key, exp)
    if not rows:
        raise OrderError("Empty option chain")
    atm = min(range(len(rows)), key=lambda i: abs(rows[i]["strike"] - spot))
    rows = rows[max(0, atm - STRIKES_EACH_SIDE): atm + STRIKES_EACH_SIDE + 1]
    out = []
    for x in rows:
        rec = {"strike": float(x["strike"])}
        for s in ("CE", "PE"):
            o = x.get(s) or {}
            rec[s] = _clean({k: o.get(k) for k in ("key", "ltp", "bid", "ask", "iv", "oi")})
        out.append(rec)
    atm = min(range(len(out)), key=lambda i: abs(out[i]["strike"] - spot))
    a = out[atm]
    # the forward the options are priced off (put-call parity at the money); spot is the fallback
    fwd = a["strike"] + a["CE"]["ltp"] - a["PE"]["ltp"] if a["CE"].get("ltp") and a["PE"].get("ltp") else spot
    first = next((x[s]["key"] for x in out for s in ("CE", "PE") if x[s].get("key")), "")
    rt = ins.root(r["symbol"], r["segment"])
    return dict(symbol=r["symbol"], segment=r["segment"], root=rt, expiries=[e.isoformat() for e in exps],
                expiry=exp.isoformat(), spot=spot, forward=fwd, lot=ins.market.lot_size(key), mult=ins.contract_mult(first),
                rows=out, atm=atm, positions=_positions(rt))


def _positions(root: str) -> list[dict]:
    """Open option positions on this underlying, so the builder can show their combined payoff."""
    out = []
    for p in engine.open_positions():
        if p.get("underlying") == root and p.get("opt_type") in ("CE", "PE"):
            out.append(_clean(dict(id=p["id"], key=p["instrument_key"], expiry=(p.get("expiry") or "")[:10],
                                   strike=p["strike"], opt=p["opt_type"], side="BUY" if engine._dir(p) > 0 else "SELL",
                                   lots=p["qty"] // max(1, p["lot_size"]), price=p["entry_price"],
                                   ltp=p.get("last_price"))))
    return out


def _resolve(symbol: str, legs: list[dict]) -> tuple[dict, list[dict]]:
    """Attach instrument key, lot size and live quote to every leg: {expiry, strike, opt, side, lots}."""
    if not legs:
        raise OrderError("Add at least one leg")
    if len(legs) > MAX_LEGS:
        raise OrderError(f"At most {MAX_LEGS} legs")
    r, key = _underlying(symbol)
    lot = ins.market.lot_size(key)
    chains: dict[str, list] = {}
    out = []
    for g in legs:
        if g.get("opt") not in ("CE", "PE") or g.get("side") not in ("BUY", "SELL") or int(g.get("lots") or 0) < 1:
            raise OrderError("Each leg needs CE/PE, BUY/SELL and at least one lot")
        if g["expiry"] not in chains:
            chains[g["expiry"]] = ins.chain(key, dt.date.fromisoformat(g["expiry"]))[1]
        o = next((x[g["opt"]] for x in chains[g["expiry"]] if float(x["strike"]) == float(g["strike"])), None)
        if not o or not o.get("key"):
            raise OrderError(f"{g['strike']:g} {g['opt']} {g['expiry']} isn't in the option chain")
        out.append(dict(g, key=o["key"], lots=int(g["lots"]), lot=lot, leg=o))
    return r, out


def _spot(key: str, expiry: str) -> float | None:
    try:
        return float(ins.chain(key, dt.date.fromisoformat(expiry))[0]) or None
    except Exception:
        return None


def _basket_margin(legs: list[dict], product: str) -> float:
    """Exchange margin for the whole basket from Upstox (span + exposure after the hedge benefit, buy premium
    included). Quantity is in units on NSE/BSE and in lots on MCX."""
    body = upstox_client.MarginRequest(instruments=[upstox_client.Instrument(
        instrument_key=g["key"], quantity=g["lots"] * (1 if g["key"].startswith("MCX") else g["lot"]),
        product="I" if product == "MIS" else "D", transaction_type=g["side"]) for g in legs])
    try:
        return float(upstox_client.ChargeApi(ins.market.client()).post_margin(body).data.final_margin)
    except Exception as e:
        raise OrderError(f"Margin unavailable from Upstox, try again in a moment ({type(e).__name__})")


def margin(symbol: str, legs: list[dict], product: str) -> dict:
    _, legs = _resolve(symbol, legs)
    total = _basket_margin(legs, product)
    if not any(g["side"] == "SELL" for g in legs):
        return dict(margin=total, hedge_benefit=0.0)
    alone = sum(_basket_margin([g], product) for g in legs)
    return dict(margin=total, hedge_benefit=max(0.0, alone - total))


def place(body: dict) -> dict:
    """Fill every leg at market: buys first (at the ask), then sells (at the bid), like a broker basket.
    Short legs block the basket margin minus the premium paid for the long legs, split by lots."""
    product = body.get("product") or "NRML"
    name = (body.get("name") or "Custom strategy")[:60]
    r, legs = _resolve(body["symbol"], body.get("legs") or [])
    _, key = _underlying(body["symbol"])
    _check_open(key)
    quotes = live.quotes([g["key"] for g in legs], fresh=True)
    mult = ins.contract_mult(legs[0]["key"])
    long_cost = 0.0
    for g in legs:
        q = quotes.get(g["key"]) or {"bid": g["leg"].get("bid"), "ask": g["leg"].get("ask"), "ltp": g["leg"].get("ltp")}
        g["quote"] = q
        fill = (q.get("ask") if g["side"] == "BUY" else q.get("bid")) or q.get("ltp")
        if not fill:
            raise OrderError(f"No price for {g['strike']:g} {g['opt']}")
        if g["side"] == "BUY":
            long_cost += fill * g["lots"] * g["lot"] * mult
    short_lots = sum(g["lots"] for g in legs if g["side"] == "SELL")
    per_short_lot = None
    if short_lots:
        per_short_lot = max(0.0, _basket_margin(legs, product) - long_cost) / short_lots
    need = long_cost + (per_short_lot or 0) * short_lots
    avail = engine.account()["available"]
    if need > avail:
        raise OrderError(f"Insufficient funds: this strategy needs about ₹{need:,.0f}, available ₹{avail:,.0f}")

    rt = ins.root(r["symbol"], r["segment"])
    sid = engine.add_strategy(dict(created_at=engine.now(), name=name, symbol=r["symbol"], root=rt, segment=r["segment"],
                                   product=product, status="OPEN", entry_spot=_spot(key, legs[0]["expiry"])))
    done = []
    for g in sorted(legs, key=lambda g: g["side"] != "BUY"):
        exp = dt.date.fromisoformat(g["expiry"])
        sym = f"{rt} {float(g['strike']):,.0f} {g['opt']} {exp:%d %b %y}".upper()
        inst = dict(instrument_key=g["key"], symbol=sym, underlying=rt, expiry=exp.isoformat(), strike=float(g["strike"]),
                    opt_type=g["opt"], lot_size=g["lot"], mult=mult)
        o = engine.place_order(inst, g["lots"], "MARKET", g["quote"], g["side"], product=product, source="strategy",
                               note=name, margin_per_lot=per_short_lot if g["side"] == "SELL" else None, strategy_id=sid)
        done.append(_clean(o))
        if o["status"] == "FILLED":
            live.add_event(f"{name}: {'bought' if g['side'] == 'BUY' else 'sold'} {sym} × {o['qty']} @ {o['fill_price']:.2f}", link="strategy")
    filled = sum(o["status"] == "FILLED" for o in done)
    got = [dict(side=o["side"], opt=o["opt_type"], strike=o["strike"], lots=o["qty"] * mult, price=o["fill_price"])
           for o in done if o["status"] == "FILLED"]
    if got:
        st = payoff.stats(got, got[0]["strike"], 1, 0, 0)
        engine.update_strategy(sid, entry_net=st["net"], max_profit=None if st["open_profit"] else st["max_profit"],
                               max_loss=None if st["unlimited_loss"] else st["max_loss"])
    else:
        engine.update_strategy(sid, status="CLOSED", closed_at=engine.now())
    return dict(ok=filled == len(done), filled=filled, orders=done, strategy_id=sid,
                message=f"{name}: {filled} of {len(done)} legs filled" +
                        ("" if filled == len(done) else ". Check the order book for the rejected legs."))
