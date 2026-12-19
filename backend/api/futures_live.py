"""Live layer for the stock futures picks (scanner.futures): which contract, the futures premium (levels are shifted by
it), lot, rupee risk and Upstox margin per lot, and what futures OI says (today and over 5 sessions, front + next month
combined so the rollover doesn't look like unwinding). Only the handful of picks is fetched, so it is cheap."""
from __future__ import annotations

import concurrent.futures as cf
import datetime as dt
import logging
import time

import numpy as np
import upstox_client

from api import futures_checks, instruments as ins, strategy
from api.cache import ttl_cache
from scanner import data, futures, oi

log = logging.getLogger("futures_live")
ROLL_DAYS = 10            # front month closer than this to expiry: use the next month (a trade lasts ~7 sessions)
OI_ADJ = 10               # ordering nudge (points) when OI confirms / contradicts; not part of the replay
_store: dict = {}                 # contract key -> (fetched at, 60 days of daily candles with OI); memory only


def _fut_hist(key: str):
    """Daily candles with OI for one futures contract, fetched only for the picks on screen (cached 30 minutes)."""
    hit = _store.get(key)
    if hit and time.time() - hit[0] < 1800:
        return hit[1]
    try:
        today = dt.date.today()
        r = data._call(upstox_client.HistoryV3Api(data.client()).get_historical_candle_data1, key, "days", 1,
                       today.isoformat(), (today - dt.timedelta(days=60)).isoformat())
        df = data._frame(r.data.candles)
        _store[key] = (time.time(), df)
        return df
    except Exception as e:
        log.debug("fut hist %s: %s", key, e)
        return None


@ttl_cache(300)
def _margin(key: str, side: str, lot: int) -> float | None:
    try:
        return strategy._basket_margin([dict(key=key, side=side, lots=1, lot=lot)], "NRML")
    except Exception:
        return None


def _oi_read(side: int, cons: list[dict], q: dict) -> dict:
    """Today's and 5-session build-up on front + next month OI, and whether it backs the trade."""
    keys = [c["key"] for c in cons[:2]]
    front = q.get(keys[0]) or {}
    today = None
    if front.get("prev_close") and sum(float((q.get(k) or {}).get("prev_oi") or 0) for k in keys):
        oi_now = sum(float((q.get(k) or {}).get("oi") or 0) for k in keys)
        oi_prev = sum(float((q.get(k) or {}).get("prev_oi") or 0) for k in keys)
        pc, oc = (front["ltp"] / front["prev_close"] - 1) * 100, (oi_now / oi_prev - 1) * 100
        today = dict(label=oi.buildup(pc, oc, oi_min=0.5), price_chg=round(pc, 2), oi_chg=round(oc, 2))
    five = None
    frames = [f for f in (_fut_hist(k) for k in keys) if f is not None and len(f)]
    if frames and len(frames[0]) >= 6:
        f0 = frames[0]
        days = f0.index[-6:]
        tot = [sum(float(f.oi.get(d, 0) or 0) for f in frames) for d in days]
        if tot[0]:
            pc, oc = (f0.close.iloc[-1] / f0.close.loc[days[0]] - 1) * 100, (tot[-1] / tot[0] - 1) * 100
            five = dict(label=oi.buildup(pc, oc, oi_min=1.0), price_chg=round(pc, 2), oi_chg=round(oc, 2), since=days[0].date().isoformat())
    lab = (five or today or {}).get("label", "—")
    fresh = {1: "Long build-up", -1: "Short build-up"}[side]
    agree = "confirms" if lab == fresh else "against" if oi.BUILDUP_DIR.get(lab, 0) == -side else "weak" if lab != "—" else "unknown"
    return dict(today=today, five=five, agree=agree, adj={"confirms": OI_ADJ, "against": -OI_ADJ}.get(agree, 0))


def enrich(picks: list[dict]) -> list[dict]:
    if not picks:
        return []
    fl = ins.futures_list()["Stock futures"]
    today = dt.date.today()
    plan = []
    for p in picks:
        cons = fl.get(p["symbol"]) or []
        if not cons:
            continue
        use = cons[0] if (cons[0]["expiry"] - today).days >= ROLL_DAYS or len(cons) < 2 else cons[1]
        plan.append((p, cons, use))
    keys = list({k for p, cons, use in plan for k in [p["key"], use["key"]] + [c["key"] for c in cons[:2]]})
    try:
        q = data.quotes(keys)
    except Exception:
        q = {}
    out = []
    for p, cons, use in plan:
        spot = (q.get(p["key"]) or {}).get("ltp") or p["close"]
        fut = (q.get(use["key"]) or {}).get("ltp")
        basis = round(fut - spot, 2) if fut else None
        shift = basis or 0.0
        lot = int(use["lot"])
        R = abs(p["entry"] - p["stop"])
        o = _oi_read(p["side"], cons, q)
        out.append({**p, "contract": dict(key=use["key"], symbol=use["symbol"], expiry=use["expiry"].isoformat(),
                                          days_left=(use["expiry"] - today).days, rolled=use is not cons[0], lot=lot, ltp=fut),
                    "spot": spot, "basis": basis,
                    "fut": {k: round(p[k] + shift, 2) for k in ("entry", "stop", "t1", "t2")},
                    "per_lot": dict(value=round(lot * (fut or spot)), risk=round(lot * R), t1=round(lot * R * futures.T1_R),
                                    t2=round(lot * R * futures.T2_R),
                                    margin=_margin(use["key"], "BUY" if p["side"] > 0 else "SELL", lot)),
                    "oi": o, "rank_score": round(p["score"] + o["adj"], 1)})
    return sorted(out, key=lambda x: -x["rank_score"])


@ttl_cache(60)
def picks(asof: float) -> dict:
    """Live picks with their confirmation checklist; picks in the F&O ban or with results inside the holding window are
    removed (api/futures_checks.py) and listed with the reason."""
    res = futures.state()["result"]
    if not res or res["asof"] != asof:
        return dict(picks=[], removed=[])
    kept, removed = [], []
    for p in enrich(res.get("picks", [])[:12]):
        why = futures_checks.risk_block(p["symbol"])
        if why:
            removed.append(dict(symbol=p["symbol"], side=p["side"], reason=why))
            continue
        kept.append(p)
        if len(kept) == futures.TOP:
            break
    with cf.ThreadPoolExecutor(5) as ex:                               # news is one request per pick
        for p, items in zip(kept, ex.map(futures_checks.checklist, kept)):
            p["checks"] = items
    return dict(picks=kept, removed=removed)


def track_stats(track: list[dict]) -> dict:
    closed = [t for t in track if t["status"] not in ("WAITING", "OPEN", "EXPIRED") and t["r"] is not None]
    rs = [t["r"] for t in closed]
    wins = sum(r > 0 for r in rs)
    curve, cum = [], 0.0
    for t in sorted(closed, key=lambda t: t["exit_date"]):
        cum += t["r"]
        curve.append(dict(date=t["exit_date"], r=t["r"], cum=round(cum, 3), symbol=t["symbol"]))
    months: dict[str, dict] = {}
    for t in closed:
        m = months.setdefault(t["exit_date"][:7], dict(month=t["exit_date"][:7], n=0, wins=0, total_r=0.0))
        m["n"] += 1
        m["wins"] += t["r"] > 0
        m["total_r"] += t["r"]
    side = lambda s: [t["r"] for t in closed if t["side"] == s]
    return dict(picks=len(track), triggered=sum(t["fill_date"] is not None for t in track), closed=len(closed), wins=wins,
                win_rate=wins / len(rs) if rs else None, avg_r=float(np.mean(rs)) if rs else None, total_r=float(sum(rs)),
                best=max(rs) if rs else None, worst=min(rs) if rs else None,
                hold_med=float(np.median([t["held"] for t in closed])) if closed else None,
                open=sum(t["status"] == "OPEN" for t in track), waiting=sum(t["status"] == "WAITING" for t in track),
                expired=sum(t["status"] == "EXPIRED" for t in track),
                long=dict(n=len(side(1)), avg_r=float(np.mean(side(1))) if side(1) else None),
                short=dict(n=len(side(-1)), avg_r=float(np.mean(side(-1))) if side(-1) else None),
                curve=curve, months=sorted(months.values(), key=lambda m: m["month"], reverse=True))
