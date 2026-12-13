"""Swing picks track record: every evening's top 5 is stored with its plan frozen, and each pick's outcome is
re-derived from the daily bars after its signal day with the same simulator as the historical replay (so the record
and the probability shown with new picks are measured the same way). The first time, the last ~6 months of top-5
picks are rebuilt from the replay and marked "backfill" - simulated as of each day, not recorded live."""
from __future__ import annotations

import datetime as dt
import logging

import pandas as pd

import engine
from scanner import data, swing

log = logging.getLogger("swing_track")
ACTIVE = ("WAITING", "OPEN")
COLS = ["signal_date", "rank", "symbol", "key", "name", "sector", "score", "entry", "stop", "t1", "t2", "risk_pct", "pop",
        "pop_n", "hold_med", "hold_p25", "hold_p75", "source", "status", "fill_date", "fill", "exit_date", "exit", "r", "held",
        "half", "created_at", "updated_at"]


def _insert(con, rows: list[dict]):
    now = engine.now()
    for r in rows:
        v = {c: (None if r.get(c) in ("NaT", "nan") or (isinstance(r.get(c), float) and r.get(c) != r.get(c)) else r.get(c)) for c in COLS}
        v["created_at"] = v["updated_at"] = now
        v["half"] = int(bool(v["half"]))
        con.execute(f"INSERT OR IGNORE INTO swing_recs ({', '.join(COLS)}) VALUES ({', '.join('?' * len(COLS))})", [v[c] for c in COLS])


def _notify(text: str, kind: str = "info"):
    try:
        from api import live
        live.add_event(text, kind, "scanner:swing:Stock:")
    except Exception as e:
        log.debug("notify: %s", e)


def sync(res: dict):
    """After each run: seed the backfill once, record the new session's picks, update everything still running."""
    sd = res["signal_date"]
    with engine.db(urgent=False) as con:
        if not con.execute("SELECT 1 FROM swing_recs LIMIT 1").fetchone():
            _insert(con, [dict(t, source="backfill") for t in res["track"] if t["signal_date"] < sd])
        if not con.execute("SELECT 1 FROM swing_recs WHERE signal_date=?", (sd,)).fetchone():
            busy = {r[0] for r in con.execute(f"SELECT key FROM swing_recs WHERE status IN ({','.join('?' * len(ACTIVE))})", ACTIVE)}
            picks = [p for p in res["picks"] if p["key"] not in busy][:swing.TOP]
            _insert(con, [dict(p, rank=i + 1, source="live", status="WAITING", fill=None, exit=None, r=None, held=None, half=False)
                          for i, p in enumerate(picks)])
        else:
            picks = []
    if picks:                                                    # after the write: the bell saves to the same DB
        _notify(f"Swing top {len(picks)} for {dt.date.fromisoformat(sd):%d %b}: " + ", ".join(p["symbol"] for p in picks)
                + ". Buy-stops valid 3 sessions.")
    update()


def update():
    with engine.db() as con:
        rows = [dict(r) for r in con.execute(f"SELECT * FROM swing_recs WHERE status IN ({','.join('?' * len(ACTIVE))})", ACTIVE)]
    if not rows:
        return
    keys = sorted({r["key"] for r in rows})
    hist = data.daily(keys)
    q = data.quotes(keys)
    now = dt.datetime.now()
    changes = []
    for r in rows:
        df = hist.get(r["key"])
        if df is None or not len(df):
            continue
        df = swing._with_today_if_closed(df, q.get(r["key"]), now)
        after = df[df.index > pd.Timestamp(r["signal_date"])]
        o, h, l, c = (after[x].astype(float).to_numpy() for x in ("open", "high", "low", "close"))
        sim = swing.simulate(o, h, l, c, r["entry"], r["stop"], r["t1"], r["t2"])
        new = dict(status=sim["status"], fill=sim["fill"], exit=sim["exit"], r=sim["r"], half=int(bool(sim["half"])),
                   fill_date=after.index[sim["fill_i"]].date().isoformat() if sim["fill_i"] is not None else None,
                   exit_date=after.index[sim["exit_i"]].date().isoformat() if sim["exit_i"] is not None else None,
                   held=(sim["exit_i"] - sim["fill_i"] + 1) if sim["exit_i"] is not None else None)
        if any(new[k] != r[k] for k in ("status", "fill_date", "exit_date", "half")) or (new["r"] or 0) != (r["r"] or 0):
            changes.append((r, new))
    if not changes:
        return
    with engine.db(urgent=False) as con:
        for r, new in changes:
            con.execute(f"UPDATE swing_recs SET {', '.join(f'{k}=?' for k in new)}, updated_at=? WHERE id=?", (*new.values(), engine.now(), r["id"]))
    for r, new in changes:
        if r["source"] != "live" or new["status"] == r["status"] and new["half"] == r["half"]:
            continue
        if new["status"] == "OPEN" and r["status"] == "WAITING" and not new["half"]:
            _notify(f"Swing {r['symbol']}: entry triggered at {new['fill']:,.2f} (stop {r['stop']:,.2f}, T1 {r['t1']:,.2f}).")
        elif new["status"] == "OPEN" and new["half"] and not r["half"]:
            _notify(f"Swing {r['symbol']}: T1 {r['t1']:,.2f} hit, half booked; stop moved to entry.", "profit")
        elif new["status"] == "EXPIRED":
            _notify(f"Swing {r['symbol']}: never triggered in 3 sessions, dropped.")
        elif new["status"] not in ACTIVE:
            _notify(f"Swing {r['symbol']}: {swing.STATUS[new['status']].lower()}, {new['r']:+.2f}R.",
                    "profit" if (new["r"] or 0) > 0 else "loss")


def active() -> dict[str, dict]:
    """key -> the earliest pick still waiting or in a trade (a new signal on that stock isn't counted twice)."""
    with engine.db() as con:
        rows = [dict(r) for r in con.execute(f"SELECT key, signal_date, status, source, half FROM swing_recs WHERE status IN ({','.join('?' * len(ACTIVE))}) "
                                             "ORDER BY signal_date", ACTIVE)]
    out: dict = {}
    for r in rows:
        out.setdefault(r["key"], dict(signal_date=r["signal_date"], status=r["status"], source=r["source"], half=bool(r["half"])))
    return out


def _stats(rows: list[dict]) -> dict:
    done = [r for r in rows if r["r"] is not None and r["status"] not in ACTIVE]
    n = len(done)
    wins = [r for r in done if r["r"] > 0]
    held = sorted(r["held"] for r in done if r["held"] is not None)
    return dict(picks=len(rows), triggered=sum(r["fill_date"] is not None for r in rows), closed=n, wins=len(wins),
                win_rate=len(wins) / n if n else None, avg_r=sum(r["r"] for r in done) / n if n else None,
                total_r=sum(r["r"] for r in done), best=max((r["r"] for r in done), default=None), worst=min((r["r"] for r in done), default=None),
                hold_med=held[len(held) // 2] if held else None, open=sum(r["status"] == "OPEN" for r in rows),
                waiting=sum(r["status"] == "WAITING" for r in rows), expired=sum(r["status"] == "EXPIRED" for r in rows))


def history() -> dict:
    with engine.db() as con:
        rows = [dict(r) for r in con.execute("SELECT * FROM swing_recs ORDER BY signal_date DESC, rank")]
    for r in rows:
        r["half"] = bool(r["half"])
        r["status_text"] = swing.STATUS.get(r["status"], r["status"])
    done = sorted([r for r in rows if r["r"] is not None and r["status"] not in ACTIVE], key=lambda r: (r["exit_date"] or "", r["id"]))
    curve, cum = [], 0.0
    for r in done:
        cum += r["r"]
        curve.append(dict(date=r["exit_date"], r=r["r"], cum=cum, symbol=r["symbol"]))
    months: dict = {}
    for r in done:
        m = months.setdefault(r["exit_date"][:7], dict(month=r["exit_date"][:7], n=0, wins=0, total_r=0.0))
        m["n"] += 1; m["wins"] += r["r"] > 0; m["total_r"] += r["r"]
    return dict(rows=rows, all=_stats(rows), live=_stats([r for r in rows if r["source"] == "live"]),
                backfill=_stats([r for r in rows if r["source"] == "backfill"]), curve=curve,
                months=sorted(months.values(), key=lambda m: m["month"], reverse=True),
                since=min((r["signal_date"] for r in rows), default=None),
                live_since=min((r["signal_date"] for r in rows if r["source"] == "live"), default=None))
