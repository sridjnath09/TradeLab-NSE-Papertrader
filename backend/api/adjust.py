"""Open option strategies: live P&L, a health check and suggested adjustments when the trade goes the wrong way.

Rules are the standard ones option traders use (none is a guarantee):
- take profit at 50% of a credit strategy's max profit, or when a debit trade has doubled;
- stop when a credit trade's loss reaches 2× the credit, or a debit trade has lost half its cost;
- a short strike is "tested" when price comes within 0.3σ of it: roll that side away, close it, or roll the
  other (untested) side closer to collect more premium; hedge a lopsided delta with an ATM option;
- a bought option the price has moved away from: sell a further option against it (turn it into a spread) or roll
  it to the new ATM;
- close short options that are near the money on the last day before expiry (gamma risk).

Every suggestion comes with the whole trade's numbers before and after (booked P&L included), computed on expiry
with entry prices for the legs you keep and today's prices for new ones. This is analysis, not financial advice."""
from __future__ import annotations

import datetime as dt
import math

import engine
from api import instruments as ins, live, payoff, strategy, trading
from api.trading import OrderError, _clean

TESTED_SIGMA = 0.3       # a short strike within this many σ of the price is "tested"
ROLL_TO_SIGMA = 0.6      # roll a tested short to about this far away
TAKE_PROFIT = 0.5        # of max profit, credit strategies
STOP_CREDIT = 2.0        # × credit received
STOP_DEBIT = 0.5         # × debit paid


def _days_left(expiry: str, mcx: bool) -> float:
    end = dt.datetime.combine(dt.date.fromisoformat(expiry[:10]), dt.time(23, 30) if mcx else dt.time(15, 30))
    return max(0.0, (end - dt.datetime.now()).total_seconds() / 86400)


def _chain(key: str, expiry: str) -> tuple[float, dict]:
    spot, rows = ins.chain(key, dt.date.fromisoformat(expiry[:10]))
    return spot, {float(r["strike"]): r for r in rows}


def _near(strikes, x: float, above: bool | None = None) -> float:
    c = [k for k in strikes if above is None or (k >= x if above else k <= x)] or list(strikes)
    return min(c, key=lambda k: abs(k - x))


def _leg(p: dict, ltp: float) -> dict:
    d = 1 if int(p.get("direction") or 1) > 0 else -1
    return dict(pid=p["id"], side="BUY" if d > 0 else "SELL", opt=p["opt_type"], strike=float(p["strike"]), expiry=(p["expiry"] or "")[:10],
                lots=p["qty"] // max(1, p["lot_size"]), qty=p["qty"], mult=float(p.get("mult") or 1), lot=p["lot_size"],
                entry=float(p["entry_price"]), ltp=float(ltp), pnl=d * (ltp - p["entry_price"]) * p["qty"] * float(p.get("mult") or 1))


def _as_payoff(legs: list[dict], price_key: str) -> list[dict]:
    return [dict(side=g["side"], opt=g["opt"], strike=g["strike"], lots=g["qty"] * g["mult"], price=g[price_key]) for g in legs]


def _summary(st: dict) -> dict:
    return _clean(dict(max_profit=None if st["open_profit"] else st["max_profit"], max_loss=None if st["unlimited_loss"] else st["max_loss"],
                       breakevens=st["breakevens"], pop=st["pop"]))


def _booked(sid: int) -> float:
    return sum(p["pnl"] or 0 for p in engine.strategy_positions(sid, "CLOSED"))


def view(s: dict) -> dict:
    """One open strategy: legs with live prices, P&L, health and adjustment suggestions."""
    pos = engine.strategy_positions(s["id"])
    r = ins.row(s["symbol"])
    if not pos or not r:
        return _clean(dict(s, legs=[], pnl=_booked(s["id"]), health=dict(level="ok", notes=[]), suggestions=[]))
    key = ins.option_key(r)
    mcx = s.get("segment") == "Commodity"
    q = live.quotes([p["instrument_key"] for p in pos])
    expiries = sorted({(p["expiry"] or "")[:10] for p in pos})
    front = expiries[0]
    spot, rows = _chain(key, front)
    legs = [_leg(p, (q.get(p["instrument_key"]) or {}).get("ltp") or (rows.get(float(p["strike"])) or {}).get(p["opt_type"], {}).get("ltp")
                 or p.get("last_price") or p["entry_price"]) for p in pos]
    booked = _booked(s["id"])
    pnl = booked + sum(g["pnl"] for g in legs) - sum(p.get("charges") or 0 for p in pos)
    atm = rows.get(_near(rows, spot)) or {}
    iv = ((atm.get("CE") or {}).get("iv") or (atm.get("PE") or {}).get("iv") or 0) / 100
    days = _days_left(front, mcx)
    T = days / 365
    sigma = spot * iv * math.sqrt(T) if iv and T else spot * 0.01
    now = payoff.stats(_as_payoff(legs, "entry"), spot, 1, iv, T, offset=booked)
    ctx = dict(sid=s["id"], spot=spot, sigma=sigma, rows=rows, front=front, iv=iv, T=T, booked=booked, days=days,
               calendar=len(expiries) > 1, units=legs[0]["lot"] * legs[0]["mult"])
    health, sugg = _suggest(s, legs, pnl, ctx)
    for x in sugg:
        x["after"] = _after(legs, x["actions"], ctx)
    return _clean(dict(
        id=s["id"], name=s["name"], symbol=s["symbol"], root=s["root"], segment=s.get("segment"), product=s.get("product"),
        created_at=s["created_at"], adjustments=s.get("adjustments") or 0, entry_net=s.get("entry_net"),
        entry_max_profit=s.get("max_profit"), entry_max_loss=s.get("max_loss"), spot=spot, sigma=sigma, iv=iv * 100,
        expiry=front, days=round(days, 1), booked=booked, pnl=pnl, legs=legs, now=_summary(now), health=health,
        suggestions=sugg))


def _suggest(s: dict, legs: list[dict], pnl: float, c: dict) -> tuple[dict, list[dict]]:
    notes, out, level, good = [], [], "ok", False
    S, sg, rows = c["spot"], c["sigma"], c["rows"]
    strikes = sorted(rows)
    net = s.get("entry_net") or 0
    maxp = s.get("max_profit")
    exit_all = [dict(type="exit", pid=g["pid"]) for g in legs]

    def add(title, why, actions, lvl="watch"):
        out.append(dict(title=title, why=why, actions=actions, level=lvl))

    # ---- profit target / stop ----
    if net > 0 and maxp and pnl >= TAKE_PROFIT * maxp:
        level = "act"; good = True; notes.append(f"Profit is {100 * pnl / maxp:.0f}% of the maximum.")
        add("Book profit: close everything", "You've made over half the maximum profit. Holding for the rest risks giving it back for a small extra gain.", exit_all, "act")
    elif net < 0 and pnl >= -net:
        level = "act"; good = True; notes.append("The trade has doubled its cost.")
        add("Book profit: close everything", "The position is worth double what you paid. Consider booking or exiting part of it.", exit_all, "act")
    if net > 0 and pnl <= -STOP_CREDIT * net:
        level = "act"; good = False; notes.append(f"Loss is {-pnl / net:.1f}× the credit received.")
        add("Stop loss: close everything", f"Loss has reached {STOP_CREDIT:g}× the premium collected, the usual stop for credit trades.", exit_all, "act")
    elif net < 0 and pnl <= STOP_DEBIT * net:
        level = "act"; good = False; notes.append(f"Lost {100 * pnl / net:.0f}% of the premium paid.")
        add("Stop loss: close everything", "Half the premium paid is gone; most traders cut debit trades here.", exit_all, "act")

    if c["calendar"]:
        notes.append("Mixed expiries: only profit/stop checks apply.")
        return dict(level=level, good=good, notes=notes), out

    # ---- tested short strikes ----
    def side_legs(opt):
        sh = [g for g in legs if g["side"] == "SELL" and g["opt"] == opt]
        lg = [g for g in legs if g["side"] == "BUY" and g["opt"] == opt]
        return sh, lg
    for opt, other in (("CE", "PE"), ("PE", "CE")):
        sh, lg = side_legs(opt)
        if not sh:
            continue
        k = min(g["strike"] for g in sh) if opt == "CE" else max(g["strike"] for g in sh)
        dist = (k - S) if opt == "CE" else (S - k)                       # >0 while the short is out of the money
        e0 = s.get("entry_spot") or S
        dist0 = (k - e0) if opt == "CE" else (e0 - k)                    # the same at entry
        toward = (S - e0) if opt == "CE" else (e0 - S)                   # how far price has moved toward this short
        # a short sold near the money (iron butterfly, straddle) is "tested" only once price has moved 0.5σ its way
        if dist > TESTED_SIGMA * sg or (dist0 <= TESTED_SIGMA * sg and toward < 0.5 * sg):
            continue
        breached = dist < 0
        level = "act" if breached else max(level, "watch", key=["ok", "watch", "act"].index)
        good = False
        word = "call" if opt == "CE" else "put"
        notes.append(f"Short {word} {k:,.0f} is {'breached' if breached else 'being tested'} ({S:,.0f} vs {k:,.0f}).")
        wing = [g for g in lg if (g["strike"] > k if opt == "CE" else g["strike"] < k)]
        lots = sum(g["lots"] for g in sh)
        width = abs(wing[0]["strike"] - k) if wing else None
        newk = _near(strikes, S + ROLL_TO_SIGMA * sg, True) if opt == "CE" else _near(strikes, S - ROLL_TO_SIGMA * sg, False)
        acts = [dict(type="exit", pid=g["pid"]) for g in sh + wing] + [dict(type="open", side="SELL", opt=opt, strike=newk, expiry=c["front"], lots=lots)]
        if width:
            acts.append(dict(type="open", side="BUY", opt=opt, strike=_near(strikes, newk + width if opt == "CE" else newk - width), expiry=c["front"], lots=lots))
        add(f"Roll the {word} side {'up' if opt == 'CE' else 'down'} to {newk:,.0f}",
            f"Buy back the tested {word}{' spread' if width else ''} and sell it again about {ROLL_TO_SIGMA}σ away, giving price room. Usually costs a debit now.", acts,
            "act" if breached else "watch")
        add(f"Close the {word} side", f"Take the loss on the tested {word}{' spread' if width else ''} and keep the rest of the position.",
            [dict(type="exit", pid=g["pid"]) for g in sh + wing], "watch")
        osh, olg = side_legs(other)
        if osh:                                                          # untested side of a condor / strangle
            ok = max(g["strike"] for g in osh) if other == "PE" else min(g["strike"] for g in osh)
            target = _near(strikes, S - 0.4 * sg, False) if other == "PE" else _near(strikes, S + 0.4 * sg, True)
            if (other == "PE" and target > ok) or (other == "CE" and target < ok):
                owing = [g for g in olg if (g["strike"] < ok if other == "PE" else g["strike"] > ok)]
                ow = abs(owing[0]["strike"] - ok) if owing else None
                olots = sum(g["lots"] for g in osh)
                acts2 = [dict(type="exit", pid=g["pid"]) for g in osh + owing] + [dict(type="open", side="SELL", opt=other, strike=target, expiry=c["front"], lots=olots)]
                if ow:
                    acts2.append(dict(type="open", side="BUY", opt=other, strike=_near(strikes, target - ow if other == "PE" else target + ow), expiry=c["front"], lots=olots))
                oword = "put" if other == "PE" else "call"
                add(f"Roll the untested {oword} side to {target:,.0f}",
                    f"Move the {oword} side closer to the price to collect more premium, which offsets part of the loss on the {word} side. Narrows the profit zone.", acts2)

    # ---- net delta hedge ----
    delta = 0.0
    for g in legs:
        dl = ((rows.get(g["strike"]) or {}).get(g["opt"]) or {}).get("delta")
        if dl is not None:
            delta += (1 if g["side"] == "BUY" else -1) * float(dl) * g["qty"]
    lot_units = legs[0]["lot"]
    if abs(delta) >= 0.5 * lot_units and any(g["side"] == "SELL" for g in legs):
        opt = "CE" if delta < 0 else "PE"
        atm = _near(strikes, S)
        n = max(1, round(abs(delta) / (0.5 * lot_units)))
        add(f"Hedge delta: buy {n} lot{'s' if n > 1 else ''} ATM {atm:,.0f} {opt}",
            f"The position behaves like {'short' if delta < 0 else 'long'} {abs(delta):,.0f} units of the underlying (net delta). An ATM {'call' if opt == 'CE' else 'put'} (delta ≈ 0.5) offsets most of it.",
            [dict(type="open", side="BUY", opt=opt, strike=atm, expiry=c["front"], lots=n)])

    # ---- bought options the price moved away from ----
    longs = [g for g in legs if g["side"] == "BUY"]
    if longs and not any(g["side"] == "SELL" for g in legs):
        e0 = s.get("entry_spot") or S
        for g in longs:
            against = (e0 - S) if g["opt"] == "CE" else (S - e0)          # how far price moved the wrong way since entry
            if against < 0.5 * sg:
                continue
            word = "call" if g["opt"] == "CE" else "put"
            notes.append(f"Price has moved {against:,.0f} points against the bought {g['strike']:,.0f} {g['opt']} since entry ({e0:,.0f} → {S:,.0f}).")
            level = max(level, "watch", key=["ok", "watch", "act"].index)
            far = _near(strikes, g["strike"] + sg, True) if g["opt"] == "CE" else _near(strikes, g["strike"] - sg, False)
            add(f"Sell a {far:,.0f} {g['opt']} against it (make it a spread)",
                f"Collects premium to cut your cost and time decay; caps the gain beyond {far:,.0f}.",
                [dict(type="open", side="SELL", opt=g["opt"], strike=far, expiry=c["front"], lots=g["lots"])])
            atm = _near(strikes, S)
            if atm != g["strike"]:
                add(f"Roll the {word} to the ATM {atm:,.0f}", f"Exit the far {word} and buy the at-the-money one so the position responds to moves again. Costs more premium.",
                    [dict(type="exit", pid=g["pid"]), dict(type="open", side="BUY", opt=g["opt"], strike=atm, expiry=c["front"], lots=g["lots"])])

    # ---- expiry ----
    if c["days"] <= 1.2 and any(g["side"] == "SELL" and abs(g["strike"] - S) <= 0.5 * sg for g in legs):
        level = max(level, "watch", key=["ok", "watch", "act"].index)
        notes.append("Expiry is close and a short strike is near the price.")
        add("Close before expiry", "On the last day small moves swing short options sharply (gamma). Closing removes that risk.", exit_all)

    # de-duplicate exits-all suggestions
    seen, uniq = set(), []
    for x in out:
        if x["title"] not in seen:
            seen.add(x["title"]); uniq.append(x)
    if not notes:
        notes.append("Price is comfortably away from the short strikes. No action needed.")
    return dict(level=level, good=good and level == "act", notes=notes), uniq


def _price(rows: dict, strike: float, opt: str, side: str) -> float | None:
    o = (rows.get(float(strike)) or {}).get(opt) or {}
    return (o.get("ask") if side == "BUY" else o.get("bid")) or o.get("ltp")


def _after(legs: list[dict], actions: list[dict], c: dict) -> dict:
    """Whole-trade numbers if this adjustment is made now."""
    gone = {a["pid"] for a in actions if a["type"] == "exit"}
    keep = [g for g in legs if g["pid"] not in gone]
    booked = c["booked"] + sum(g["pnl"] for g in legs if g["pid"] in gone)
    cash = 0.0
    new = []
    for a in actions:
        if a["type"] == "exit":
            g = next(x for x in legs if x["pid"] == a["pid"])
            cash += (1 if g["side"] == "BUY" else -1) * g["ltp"] * g["qty"] * g["mult"]
        else:
            px = _price(c["rows"], a["strike"], a["opt"], a["side"])
            a["price"] = px
            if px is None:
                return dict(error=f"No price for {a['strike']:,.0f} {a['opt']}")
            cash -= (1 if a["side"] == "BUY" else -1) * px * a["lots"] * c["units"]
            new.append(dict(side=a["side"], opt=a["opt"], strike=a["strike"], lots=a["lots"] * c["units"], price=px))
    st = payoff.stats(_as_payoff(keep, "entry") + new, c["spot"], 1, c["iv"], c["T"], offset=booked)
    return dict(cash=cash, **_summary(st), legs_after=len(keep) + len(new))


def overview() -> list[dict]:
    out = []
    for s in engine.strategies("OPEN"):
        try:
            out.append(view(s))
        except Exception as e:                                           # one bad chain must not hide the rest
            out.append(_clean(dict(id=s["id"], name=s["name"], symbol=s["symbol"], root=s["root"], error=str(e), legs=[], suggestions=[],
                                   health=dict(level="ok", notes=[]))))
    return out


def closed(limit: int = 20) -> list[dict]:
    rows = []
    for s in engine.strategies("CLOSED")[:limit]:
        rows.append(_clean(dict(id=s["id"], name=s["name"], symbol=s["symbol"], created_at=s["created_at"], closed_at=s["closed_at"],
                                adjustments=s.get("adjustments") or 0, entry_net=s.get("entry_net"),
                                pnl=sum(p["pnl"] or 0 for p in engine.strategy_positions(s["id"], "CLOSED")))))
    return rows


def apply(sid: int, actions: list[dict]) -> dict:
    """Run an adjustment: exits first, then new legs (buys before sells) tagged to the same strategy."""
    s = next((x for x in engine.strategies("OPEN") if x["id"] == sid), None)
    if not s:
        raise OrderError("Strategy not found or already closed")
    pos = {p["id"]: p for p in engine.strategy_positions(sid)}
    exits = [a for a in actions if a.get("type") == "exit"]
    opens = [a for a in actions if a.get("type") == "open"]
    if any(a.get("pid") not in pos for a in exits) or any(a.get("type") not in ("exit", "open") for a in actions):
        raise OrderError("This adjustment no longer matches the open legs. Refresh and try again.")
    if opens:
        r, legs = strategy._resolve(s["symbol"], [dict(expiry=a["expiry"], strike=a["strike"], opt=a["opt"], side=a["side"], lots=a["lots"]) for a in opens])
        trading._check_open(ins.option_key(r))
    per_short = None
    if opens:
        quotes = live.quotes([g["key"] for g in legs], fresh=True)
        mult = ins.contract_mult(legs[0]["key"])
        gone = {a["pid"] for a in exits}
        remaining = [p for p in pos.values() if p["id"] not in gone]
        short_lots = sum(g["lots"] for g in legs if g["side"] == "SELL")
        if short_lots:
            basket = [dict(key=p["instrument_key"], side="BUY" if int(p.get("direction") or 1) > 0 else "SELL",
                           lots=p["qty"] // max(1, p["lot_size"]), lot=p["lot_size"]) for p in remaining] + \
                     [dict(key=g["key"], side=g["side"], lots=g["lots"], lot=g["lot"]) for g in legs]
            total = strategy._basket_margin(basket, s.get("product") or "NRML")
            have = sum(engine._margin(p) for p in remaining)
            new_long = sum(((quotes.get(g["key"]) or {}).get("ask") or g["leg"].get("ltp") or 0) * g["lots"] * g["lot"] * mult
                           for g in legs if g["side"] == "BUY")
            per_short = max(0.0, total - have - new_long) / short_lots
    msgs = []
    for a in exits:
        res = trading.exit_position(a["pid"])
        msgs.append(f"closed {pos[a['pid']]['symbol']} @ {res['price']:.2f}")
    if opens:
        rt = s["root"]
        for g in sorted(legs, key=lambda g: g["side"] != "BUY"):
            exp = dt.date.fromisoformat(g["expiry"])
            sym = f"{rt} {float(g['strike']):,.0f} {g['opt']} {exp:%d %b %y}".upper()
            inst = dict(instrument_key=g["key"], symbol=sym, underlying=rt, expiry=exp.isoformat(), strike=float(g["strike"]),
                        opt_type=g["opt"], lot_size=g["lot"], mult=mult)
            q = quotes.get(g["key"]) or {"bid": g["leg"].get("bid"), "ask": g["leg"].get("ask"), "ltp": g["leg"].get("ltp")}
            o = engine.place_order(inst, g["lots"], "MARKET", q, g["side"], product=s.get("product") or "NRML", source="strategy",
                                   note=f"{s['name']} adjustment", margin_per_lot=per_short if g["side"] == "SELL" else None, strategy_id=sid)
            msgs.append(f"{'bought' if g['side'] == 'BUY' else 'sold'} {sym}" + (f" @ {o['fill_price']:.2f}" if o["status"] == "FILLED" else f" REJECTED: {o.get('note')}"))
    still_open = bool(engine.strategy_positions(sid))
    engine.update_strategy(sid, adjustments=(s.get("adjustments") or 0) + 1,
                           **({"status": "OPEN", "closed_at": None} if still_open else {}))
    text = f"{s['name']} adjusted: " + "; ".join(msgs)
    live.add_event(text, link="strategy")
    return dict(ok=True, message=text)


def exit_all(sid: int) -> dict:
    pos = engine.strategy_positions(sid)
    if not pos:
        raise OrderError("Nothing open in this strategy")
    for p in pos:
        trading.exit_position(p["id"])
    s = next((x for x in engine.strategies(None) if x["id"] == sid), {})
    total = sum(p["pnl"] or 0 for p in engine.strategy_positions(sid, "CLOSED"))
    live.add_event(f"Closed {s.get('name', 'strategy')}: P&L ₹{total:,.0f}", "profit" if total > 0 else "loss" if total < 0 else "info", "strategy")
    return dict(ok=True, pnl=total)
