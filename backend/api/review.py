"""Portfolio review for the paper account: what is at risk now, how the closed trades have done (and where the money
came from or went), and trading-behaviour checks, ending in a short action list. Every number here is computed in
code; the optional AI summary (api/ai.py) only puts these numbers into words."""
from __future__ import annotations

import datetime as dt
import statistics as st

import engine
from api import instruments as ins
from api import trading

MIN_TRADES = 20            # below this the performance numbers are shown but called out as too few to judge
RISK_PER_TRADE = 0.02      # more than 2% of equity at risk on one trade counts as oversized
REVENGE_MIN = 15           # a new trade within 15 minutes of a losing exit
BUSY_DAY = 10              # trades closed in one day that count as a busy day
STOP_SLIP = 0.005          # an SL exit more than 0.5% beyond the stop counts as a slipped stop
SOURCE = {"web": "Manual orders", "manual": "Manual orders", "strategy": "Option strategies", "adjust": "Strategy adjustments",
          "assistant": "AI assistant", "proposal": "AI assistant"}


def _t(s: str | None) -> dt.datetime | None:
    try:
        return dt.datetime.fromisoformat(s) if s else None
    except ValueError:
        return None


def _mult(p: dict) -> float:
    return float(p.get("mult") or 1)


def _dir(p: dict) -> int:
    return int(p.get("direction") or 1)


def _sector(p: dict) -> str:
    kind = engine.kind_of(p["instrument_key"], p.get("opt_type"))
    r = ins.row(p.get("underlying") or "") if p.get("underlying") else None
    if r is None and kind == "EQ":
        r = ins.row(p["symbol"].replace(" (EQ)", ""))
    if r is None:
        return "Commodity" if str(p["instrument_key"]).startswith("MCX") else "Other"
    return "Index" if r["segment"] == "Index" else "Commodity" if r["segment"] == "Commodity" else (r.get("sector") or "Other")


def _hold_bucket(minutes: float) -> str:
    return "Under 1 hour" if minutes < 60 else "Same day" if minutes < 24 * 60 else "1–5 days" if minutes < 5 * 24 * 60 else "Over 5 days"


def _group(rows: list[dict], key) -> list[dict]:
    out: dict[str, dict] = {}
    for r in rows:
        g = out.setdefault(key(r), dict(name=key(r), n=0, wins=0, net=0.0))
        g["n"] += 1; g["wins"] += r["pnl"] > 0; g["net"] += r["pnl"]
    for g in out.values():
        g["win_rate"] = g["wins"] / g["n"]
    return sorted(out.values(), key=lambda g: g["net"])


def _snapshot(pf: dict) -> dict:
    """Open positions: where the capital is, what a stop-out would cost, what has no stop."""
    a, views = pf["account"], pf["positions"]
    equity = a["equity"] or 1.0
    raw = {p["id"]: p for p in engine.open_positions()}
    strategies = {s["id"]: s for s in engine.strategies("OPEN")}
    lines, no_stop, risk_total = [], [], 0.0
    seen_strategy: set[int] = set()
    for v in views:
        p = raw.get(v["id"], {})
        sid = p.get("strategy_id")
        if sid and sid in strategies:                      # option strategy legs: the strategy's max loss is the risk
            if sid not in seen_strategy:
                seen_strategy.add(sid)
                s = strategies[sid]
                risk = abs(s["max_loss"]) if s.get("max_loss") not in (None, 0) and s["max_loss"] > -1e12 else None
                lines.append(dict(symbol=s["name"] + " · " + s["symbol"], kind="Strategy", sector=_sector(p) if p else "Index",
                                  capital=sum(engine._margin(raw[x["id"]]) for x in views if raw.get(x["id"], {}).get("strategy_id") == sid),
                                  risk=risk, defined=risk is not None))
                if risk is None:
                    no_stop.append(dict(symbol=s["name"] + " · " + s["symbol"], why="unlimited loss on paper"))
                risk_total += risk or 0
            continue
        cap = engine._margin(p) if p else v["margin"] or 0
        if v.get("sl"):
            risk = max(0.0, v["direction"] * (v["ltp"] - v["sl"]) * v["qty"] * v["mult"])
        elif v["kind"] == "OPT" and v["direction"] > 0:
            risk = v["ltp"] * v["qty"] * v["mult"]              # a bought option can at worst go to zero
        else:
            risk = None
        if risk is None or (v["kind"] == "OPT" and v["direction"] > 0 and not v.get("sl")):
            no_stop.append(dict(symbol=v["symbol"], why="no stop-loss" + (": premium can go to zero" if v["kind"] == "OPT" else "")))
        lines.append(dict(symbol=v["symbol"], kind=v["kind"], sector=_sector(p) if p else "Other", capital=cap, risk=risk, defined=risk is not None))
        risk_total += risk or 0
    cap_total = sum(x["capital"] for x in lines) or 0.0
    by = lambda f: sorted(({"name": k, "capital": sum(x["capital"] for x in lines if f(x) == k)} for k in {f(x) for x in lines}),
                          key=lambda g: -g["capital"])
    top = max(lines, key=lambda x: x["capital"], default=None)
    return dict(positions=len(lines), capital=cap_total, capital_pct=100 * cap_total / equity, cash_pct=100 * a["cash"] / equity,
                open_risk=risk_total, open_risk_pct=100 * risk_total / equity, undefined=sum(not x["defined"] for x in lines),
                largest=dict(symbol=top["symbol"], pct=100 * top["capital"] / equity) if top else None,
                by_sector=by(lambda x: x["sector"]), by_kind=by(lambda x: x["kind"]), no_stop=no_stop, lines=sorted(lines, key=lambda x: -x["capital"]))


def _performance(closed: list[dict], initial: float) -> dict:
    rows = []
    for p in closed:
        e, x = _t(p["entry_at"]), _t(p["exit_at"])
        if x is None:
            continue
        mins = (x - e).total_seconds() / 60 if e else 0.0
        rows.append(dict(p, pnl=float(p["pnl"] or 0), mins=max(0.0, mins), exit_t=x, entry_t=e,
                         kind=engine.kind_of(p["instrument_key"], p.get("opt_type")), product=p.get("product") or "MIS",
                         source=SOURCE.get(p.get("source") or "web", (p.get("source") or "Other").title())))
    rows.sort(key=lambda r: r["exit_t"])
    n = len(rows)
    if not n:
        return dict(trades=0, rows=[])
    wins = [r["pnl"] for r in rows if r["pnl"] > 0]
    losses = [r["pnl"] for r in rows if r["pnl"] <= 0]
    gross_w, gross_l = sum(wins), -sum(losses)
    eq, peak, dd, dd_at = initial, initial, 0.0, None
    streak = worst_streak = 0
    for r in rows:
        eq += r["pnl"]
        peak = max(peak, eq)
        if peak - eq > dd:
            dd, dd_at = peak - eq, r["exit_t"].date().isoformat()
        streak = streak + 1 if r["pnl"] <= 0 else 0
        worst_streak = max(worst_streak, streak)
    charges = sum(float(r.get("charges") or 0) for r in rows)
    gross = sum(r["pnl"] for r in rows) + charges
    return dict(
        trades=n, net=sum(r["pnl"] for r in rows), wins=len(wins), win_rate=len(wins) / n,
        avg_win=st.mean(wins) if wins else None, avg_loss=st.mean(losses) if losses else None,
        payoff=(st.mean(wins) / -st.mean(losses)) if wins and losses and st.mean(losses) < 0 else None,
        profit_factor=gross_w / gross_l if gross_l > 0 else None, expectancy=sum(r["pnl"] for r in rows) / n,
        max_dd=dd, max_dd_pct=100 * dd / initial if initial else None, max_dd_at=dd_at, losing_streak=worst_streak,
        charges=charges, charges_share=100 * charges / gross if gross > 0 else None, gross=gross,
        first=rows[0]["exit_t"].date().isoformat(), last=rows[-1]["exit_t"].date().isoformat(), enough=n >= MIN_TRADES,
        by_source=_group(rows, lambda r: r["source"]), by_kind=_group(rows, lambda r: {"EQ": "Stocks", "FUT": "Futures", "OPT": "Options"}[r["kind"]]),
        by_product=_group(rows, lambda r: {"MIS": "Intraday (MIS)", "CNC": "Delivery (CNC)", "NRML": "Overnight F&O (NRML)"}.get(r["product"], r["product"])),
        by_hold=_group(rows, lambda r: _hold_bucket(r["mins"])), by_month=sorted(_group(rows, lambda r: r["exit_t"].strftime("%Y-%m")), key=lambda g: g["name"], reverse=True),
        by_symbol=_group(rows, lambda r: (r.get("underlying") or r["symbol"]).replace(" (EQ)", "")),
        rows=rows)


def _behaviour(perf: dict, initial: float) -> list[dict]:
    """Habit checks. status: ok / warn / bad / na. value is shown; detail says what it means."""
    rows = perf.get("rows") or []
    out = []
    if not rows:
        return out
    w = [r["mins"] for r in rows if r["pnl"] > 0]
    l = [r["mins"] for r in rows if r["pnl"] <= 0]
    if len(w) >= 3 and len(l) >= 3:
        mw, ml = st.median(w), st.median(l)
        ratio = ml / mw if mw else None
        out.append(dict(key="hold", title="Holding losers longer than winners", status="bad" if ratio and ratio >= 1.5 else "warn" if ratio and ratio >= 1.1 else "ok",
                        value=f"losers {_dur(ml)} vs winners {_dur(mw)}",
                        detail="Cutting winners early and giving losers time is the most common retail leak." if ratio and ratio >= 1.1 else "Losers are not being held longer than winners."))
    solo = [r for r in rows if not r.get("strategy_id")]        # option-strategy legs have defined risk (the strategy's max loss)
    with_sl = [r for r in solo if r.get("sl")]
    if solo:
        share = len(with_sl) / len(solo)
        out.append(dict(key="stops", title="Trades with a stop-loss", status="ok" if share >= 0.9 else "warn" if share >= 0.6 else "bad",
                        value=f"{round(100 * share)}% of {len(solo)} single trades" + (f" (+{len(rows) - len(solo)} strategy legs with defined risk)" if len(solo) < len(rows) else ""),
                        detail="Every trade should have a stop decided before entry." if share < 0.9 else "Stops are being set."))
    slipped = [r for r in rows if r.get("exit_reason") == "SL" and r.get("sl") and _dir(r) * (r["sl"] - r["exit_price"]) > STOP_SLIP * r["sl"]]
    big_no_sl = [r for r in solo if not r.get("sl") and perf.get("avg_loss") and r["pnl"] < 2 * perf["avg_loss"]]
    out.append(dict(key="slip", title="Losses bigger than planned", status="bad" if len(big_no_sl) >= 3 else "warn" if slipped or big_no_sl else "ok",
                    value=f"{len(slipped)} stops filled >0.5% worse · {len(big_no_sl)} no-stop losses over 2× the average loss",
                    detail="Gaps and no-stop trades turn small losses into big ones." if slipped or big_no_sl else "Losses stayed near plan."))
    sized = []
    eq = initial
    for r in rows:
        if r.get("sl") and r.get("entry_price"):
            risk = abs(r["entry_price"] - r["sl"]) * r["qty"] * _mult(r)
            if eq > 0 and risk / eq > RISK_PER_TRADE:
                sized.append(r)
        eq += r["pnl"]
    if with_sl: out.append(dict(key="size", title=f"Trades risking over {int(100 * RISK_PER_TRADE)}% of the account", status="bad" if len(sized) >= 3 else "warn" if sized else "ok",
                    value=f"{len(sized)} of {len(with_sl)} trades with a stop",
                    detail="Keep the loss at the stop to 1–2% of the account so a losing streak can't sink it." if sized else "Position sizes are within 2% risk."))
    by_entry = sorted(rows, key=lambda r: r["entry_t"] or r["exit_t"])
    losses_exit = [r["exit_t"] for r in rows if r["pnl"] < 0]
    rev = [r for r in by_entry if r["entry_t"] and any(0 <= (r["entry_t"] - x).total_seconds() <= REVENGE_MIN * 60 for x in losses_exit)]
    others = [r for r in rows if r not in rev]
    if rev:
        wr, wo = sum(r["pnl"] > 0 for r in rev) / len(rev), sum(r["pnl"] > 0 for r in others) / len(others) if others else 0
        out.append(dict(key="revenge", title=f"Re-entering within {REVENGE_MIN} min of a loss", status="bad" if len(rev) >= 3 and wr < wo else "warn",
                        value=f"{len(rev)} trades · {round(100 * wr)}% won (others {round(100 * wo)}%) · net ₹{sum(r['pnl'] for r in rev):,.0f}",
                        detail="Quick re-entries after a loss are often emotional; a short cooling-off rule helps." if wr < wo else "These re-entries haven't done worse than other trades."))
    else:
        out.append(dict(key="revenge", title=f"Re-entering within {REVENGE_MIN} min of a loss", status="ok", value="none", detail="No quick re-entries after losses."))
    days: dict[str, list] = {}
    for r in rows:
        days.setdefault(r["exit_t"].date().isoformat(), []).append(r["pnl"])
    busy = {d: v for d, v in days.items() if len(v) >= BUSY_DAY}
    if busy:
        avg_busy = st.mean(sum(v) for v in busy.values())
        calm = [sum(v) for d, v in days.items() if d not in busy]
        avg_calm = st.mean(calm) if calm else 0.0
        out.append(dict(key="busy", title=f"Busy days ({BUSY_DAY}+ trades)", status="bad" if avg_busy < min(0, avg_calm) else "warn",
                        value=f"{len(busy)} days · avg ₹{avg_busy:,.0f}/day vs ₹{avg_calm:,.0f} on other days",
                        detail="Overtrading days cost more than they make." if avg_busy < avg_calm else "Busy days haven't been worse."))
    sq = [r for r in rows if r.get("exit_reason") == "SQUARE-OFF"]
    if sq:
        out.append(dict(key="squareoff", title="Intraday trades auto-closed at 3:20 pm", status="warn" if len(sq) >= 3 else "ok",
                        value=f"{len(sq)} trades · net ₹{sum(r['pnl'] for r in sq):,.0f}",
                        detail="Trades left to the square-off had no exit plan for the day." if len(sq) >= 3 else "Rare."))
    if perf.get("charges_share") is not None:
        cs = perf["charges_share"]
        out.append(dict(key="charges", title="Charges as a share of gross profit", status="bad" if cs >= 40 else "warn" if cs >= 20 else "ok",
                        value=f"₹{perf['charges']:,.0f} · {cs:.0f}% of gross", detail="Frequent small trades hand a large share to costs." if cs >= 20 else "Costs are a small share."))
    return out


def _dur(m: float) -> str:
    return f"{m:.0f} min" if m < 60 else f"{m / 60:.1f} h" if m < 24 * 60 else f"{m / 1440:.1f} days"


def _actions(snap: dict, perf: dict, beh: list[dict]) -> list[dict]:
    """Ordered, specific to-dos from the numbers (most important first)."""
    a = []
    for x in snap["no_stop"][:5]:
        a.append(dict(level="high", text=f"{x['symbol']}: {x['why']}. Set a stop (or a defined-risk structure) now."))
    if snap["open_risk_pct"] > 6:
        a.append(dict(level="high", text=f"Open risk is {snap['open_risk_pct']:.1f}% of equity if every stop is hit. Keep total open risk under ~6%."))
    if snap["largest"] and snap["largest"]["pct"] > 25:
        a.append(dict(level="medium", text=f"{snap['largest']['symbol']} uses {snap['largest']['pct']:.0f}% of equity. One position that size dominates the account."))
    top_sector = snap["by_sector"][0] if snap["by_sector"] else None
    if top_sector and snap["capital"] and top_sector["capital"] / snap["capital"] > 0.5 and snap["positions"] >= 3:
        a.append(dict(level="medium", text=f"{round(100 * top_sector['capital'] / snap['capital'])}% of deployed capital is in {top_sector['name']}. These positions tend to move together."))
    for b in beh:
        if b["status"] == "bad":
            a.append(dict(level="medium", text=f"{b['title']}: {b['value']}. {b['detail']}"))
    if perf.get("trades"):
        worst = [g for g in perf["by_source"] + perf["by_kind"] if g["n"] >= 5 and g["net"] < 0]
        if worst:
            w = min(worst, key=lambda g: g["net"])
            a.append(dict(level="medium", text=f"{w['name']} lost ₹{-w['net']:,.0f} over {w['n']} trades ({round(100 * w['win_rate'])}% won). Review or pause that style."))
        best = [g for g in perf["by_source"] + perf["by_kind"] if g["n"] >= 5 and g["net"] > 0]
        if best:
            b = max(best, key=lambda g: g["net"])
            a.append(dict(level="info", text=f"{b['name']} made ₹{b['net']:,.0f} over {b['n']} trades: your strongest area so far."))
        if not perf["enough"]:
            a.append(dict(level="info", text=f"Only {perf['trades']} closed trades: too few to judge any pattern with confidence (aim for {MIN_TRADES}+)."))
    for b in beh:
        if b["status"] == "warn" and len(a) < 8:
            a.append(dict(level="info", text=f"{b['title']}: {b['value']}."))
    if not a:
        a.append(dict(level="info", text="Nothing needs attention right now."))
    return a


def review() -> dict:
    pf = trading.portfolio()
    a = engine.account()
    initial = float(a["initial_capital"])
    snap = _snapshot(pf)
    perf = _performance(engine.closed_positions(), initial)
    beh = _behaviour(perf, initial)
    acts = _actions(snap, perf, beh)
    perf_out = {k: v for k, v in perf.items() if k not in ("rows",)}
    perf_out["by_symbol"] = (perf.get("by_symbol") or [])[:5] + (perf.get("by_symbol") or [])[-5:] if perf.get("by_symbol") else []
    return trading._clean(dict(asof=dt.datetime.now().isoformat(timespec="seconds"), account=pf["account"], snapshot=snap,
                               performance=perf_out, behaviour=beh, actions=acts))


# ---------------- real Upstox holdings (snapshot from api/upstox_link.py) ----------------
def holdings_review(snap: dict) -> dict:
    """Each holding's weight, P&L and chart health from the app's own market data, plus portfolio-level checks."""
    import pandas as pd
    from scanner import data, swing
    hs = [dict(h) for h in snap.get("holdings") or [] if h.get("qty")]
    keys = [h["key"] for h in hs if h.get("key")]
    hist = data.daily(keys + [swing.NIFTY]) if keys else {}
    q = data.quotes(keys) if keys else {}
    nifty = hist.get(swing.NIFTY, pd.DataFrame())
    for h in hs:
        qt = q.get(h.get("key")) or {}
        h["ltp"] = qt.get("ltp") or h.get("ltp") or h.get("avg") or 0.0
        h["close"] = qt.get("prev_close") or h.get("close")
        h["value"] = h["qty"] * h["ltp"]
        h["invested"] = h["qty"] * (h.get("avg") or h["ltp"])
        h["pnl"] = h["value"] - h["invested"]
        h["pnl_pct"] = 100 * (h["ltp"] / h["avg"] - 1) if h.get("avg") else None
        h["day_pnl"] = h["qty"] * (h["ltp"] - h["close"]) if h.get("close") else None
        r = ins.row(h["symbol"]) or {}
        h["sector"] = r.get("sector") or "Other"
        df = hist.get(h.get("key"))
        h["chart"] = None
        if df is not None and len(df) >= 60 and len(nifty):
            try:
                d = swing.features(data.with_today(df, qt) if qt else df, nifty)
                x = d.iloc[-1]
                up = x.close > x.ema50 > x.ema200 if pd.notna(x.ema200) else x.close > x.ema50
                down = x.close < x.ema50 < x.ema200 if pd.notna(x.ema200) else x.close < x.ema50
                gates = [k[2:] for k in d.columns if k.startswith("g_")]
                h["chart"] = dict(trend="Uptrend" if up else "Downtrend" if down else "Mixed",
                                  above200=bool(x.close > x.ema200) if pd.notna(x.ema200) else None,
                                  from_high=float(100 * (x.close / d.high.tail(250).max() - 1)),
                                  rs=float(100 * (x.r63 - x.n63)) if pd.notna(x.r63) and pd.notna(x.n63) else None,
                                  rsi=float(x.rsi), swing_ok=bool(x.ok), swing_pass=int(sum(bool(x["g_" + g]) for g in gates)), swing_of=len(gates))
            except Exception:
                pass
    total = sum(h["value"] for h in hs) or 0.0
    for h in hs:
        h["weight"] = 100 * h["value"] / total if total else 0.0
    hs.sort(key=lambda h: -h["value"])
    sectors: dict[str, float] = {}
    for h in hs:
        sectors[h["sector"]] = sectors.get(h["sector"], 0.0) + h["weight"]
    by_sector = sorted(({"name": k, "weight": v} for k, v in sectors.items()), key=lambda g: -g["weight"])
    down = [h for h in hs if (h.get("chart") or {}).get("trend") == "Downtrend"]
    below200 = [h for h in hs if (h.get("chart") or {}).get("above200") is False]
    deep = [h for h in hs if (h.get("pnl_pct") or 0) <= -20]
    lag = [h for h in hs if ((h.get("chart") or {}).get("rs") or 0) <= -10]
    tiny = [h for h in hs if h["weight"] < 1]
    unknown = [h for h in hs if not h.get("chart")]
    invested = sum(h["invested"] for h in hs)
    acts = []
    for h in hs:
        if h["weight"] > 20:
            acts.append(dict(level="high", text=f"{h['symbol']} is {h['weight']:.0f}% of the portfolio. One stock that size decides most of your result."))
    if by_sector and by_sector[0]["weight"] > 35 and len(hs) >= 3:
        acts.append(dict(level="medium", text=f"{by_sector[0]['weight']:.0f}% is in {by_sector[0]['name']}. These holdings tend to move together."))
    if down:
        w = sum(h["weight"] for h in down)
        acts.append(dict(level="medium", text=f"{len(down)} holding{'s' if len(down) > 1 else ''} in a downtrend (below the 50 and 200 EMA), {w:.0f}% of value: "
                         + ", ".join(h["symbol"] for h in down[:6]) + ". Decide whether the reason you bought still holds."))
    if deep:
        acts.append(dict(level="medium", text="Down more than 20% from your cost: " + ", ".join(f"{h['symbol']} ({h['pnl_pct']:.0f}%)" for h in deep[:6])
                         + ". Averaging down into a downtrend is how small losses become large ones."))
    if lag:
        acts.append(dict(level="info", text="Trailing Nifty by 10+ points over 3 months: " + ", ".join(h["symbol"] for h in lag[:6]) + "."))
    if len(tiny) >= 3:
        acts.append(dict(level="info", text=f"{len(tiny)} holdings are under 1% each ({sum(h['weight'] for h in tiny):.1f}% together). Too small to matter; consider consolidating."))
    leaders = [h for h in hs if (h.get("chart") or {}).get("trend") == "Uptrend" and ((h.get("chart") or {}).get("rs") or 0) > 0]
    if leaders:
        acts.append(dict(level="info", text=f"In uptrends and beating Nifty: {', '.join(h['symbol'] for h in leaders[:6])} ({sum(h['weight'] for h in leaders):.0f}% of value)."))
    if unknown:
        acts.append(dict(level="info", text=f"No chart data for {', '.join(h['symbol'] for h in unknown[:5])}: shown without trend checks."))
    if not acts:
        acts.append(dict(level="info", text="Nothing stands out: no concentration, trend or deep-loss flags."))
    mf = snap.get("mf") or []
    return trading._clean(dict(
        at=snap.get("at"), holdings=hs, positions=snap.get("positions") or [], funds=snap.get("funds"), mf=mf,
        summary=dict(count=len(hs), value=total, invested=invested, pnl=total - invested, pnl_pct=100 * (total / invested - 1) if invested else None,
                     day_pnl=sum(h["day_pnl"] or 0 for h in hs), top=hs[0]["symbol"] if hs else None, top_weight=hs[0]["weight"] if hs else None,
                     top5=sum(h["weight"] for h in hs[:5]), down_weight=sum(h["weight"] for h in down), below200=len(below200),
                     mf_value=sum(m["value"] or 0 for m in mf)),
        by_sector=by_sector, actions=acts, note=snap.get("raw_note")))
