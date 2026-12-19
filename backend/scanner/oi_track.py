"""Where are option writers adding or leaving? Option-chain OI snapshots through the day + per-strike actions.

A small background thread snapshots option chains every SNAP_EVERY seconds during market hours: Nifty 50, Sensex and
Bank Nifty (nearest expiry) always, from the open, so "1 hour" works whenever the page is opened; anything else opened in
the OI-change view (any expiry) while it was viewed in the last ACTIVE seconds. Snapshots are kept for the day (memory
+ .cache/oi_snap.pkl, copied to the cloud by cachesync so a restart keeps them), so "last 5 / 15 / 30 min / 1 hour" can
be compared with now. "Yesterday" needs no snapshots (the chain has yesterday's OI/close).

Per strike and side, comparing now with the base (yesterday's close for Today, or an earlier snapshot):
  OI up,   premium down -> Writing         (sellers adding: calls = resistance building, puts = support building)
  OI down, premium up   -> Writers exiting (short covering: calls = resistance breaking, puts = support breaking)
  OI up,   premium up   -> Buying
  OI down, premium down -> Unwinding       (buyers leaving)
"""
from __future__ import annotations

import datetime as dt
import pickle
import threading
import time

import numpy as np
import pandas as pd

import market
from scanner import oi, universe
from scanner.universe import CACHE

SNAP_EVERY, ACTIVE = 120, 1800                       # snapshot every 2 min; keep going 30 min after the last view
DEFAULT_WATCH = ["NSE_INDEX|Nifty 50", "BSE_INDEX|SENSEX", "NSE_INDEX|Nifty Bank"]
COLS = ["strike", "CE_oi", "PE_oi", "CE_ltp", "PE_ltp"]
_snaps: dict = {}                                     # (key, expiry) -> list[(ts, DataFrame)]
_watch: dict = {}                                     # (key, expiry or None = nearest) -> last time someone looked
_lock = threading.Lock()
_thread = None
_day = None


FILE = CACHE / "oi_snap.pkl"                         # {"day": iso date, "snaps": {...}}; a fixed name so cachesync can keep it
SAVE_EVERY = 600                                     # the whole day's snapshots are pickled at most every 10 min (memory);
_saved_at = 0.0                                      # cachesync uploads at most every 10 min anyway
_dirty = False                                       # snapshots not yet written (the collector writes them later)


def _load_day():
    global _day
    today = dt.date.today()
    if _day == today:
        return
    _snaps.clear()
    try:
        saved = pickle.loads(FILE.read_bytes()) if FILE.exists() else {}
        if saved.get("day") == today.isoformat():
            _snaps.update(saved["snaps"])
    except Exception:
        pass
    for old in CACHE.glob("oi_snap_*.pkl"):                # the old per-day files
        old.unlink(missing_ok=True)
    _day = today


def _save(force: bool = False):
    global _saved_at, _dirty
    _dirty = True
    if not force and time.time() - _saved_at < SAVE_EVERY:
        return
    _saved_at, _dirty = time.time(), False
    CACHE.mkdir(exist_ok=True)
    tmp = FILE.with_suffix(".tmp")
    tmp.write_bytes(pickle.dumps(dict(day=dt.date.today().isoformat(), snaps=dict(_snaps))))
    tmp.replace(FILE)
    import cachesync
    cachesync.changed(FILE.name)


def add_snapshot(key: str, expiry: dt.date, ch: pd.DataFrame, min_gap: float = 60):
    """Store a chain snapshot (at most one per `min_gap` seconds per underlying/expiry)."""
    if ch is None or ch.empty:
        return
    with _lock:
        _load_day()
        lst = _snaps.setdefault((key, expiry), [])
        now = time.time()
        if lst and now - lst[-1][0] < min_gap:
            return
        snap = ch[COLS].copy()
        for c in COLS[1:]:
            snap[c] = pd.to_numeric(snap[c], errors="coerce")
        lst.append((now, snap))
        _save()


def snapshots(key: str, expiry: dt.date) -> list:
    with _lock:
        _load_day()
        return list(_snaps.get((key, expiry), []))


def base_snapshot(key: str, expiry: dt.date, minutes: int, ref: float | None = None):
    """The snapshot closest to `minutes` ago, within 10% of the window (at least 2.5 min, the snapshot spacing plus
    slack), or None while still collecting: "1 hour" really compares with about an hour ago."""
    target = (ref or time.time()) - minutes * 60             # ref: after the close, the last snapshot
    best = None
    for ts, df in snapshots(key, expiry):
        if abs(ts - target) <= max(150, minutes * 6) and (best is None or abs(ts - target) < abs(best[0] - target)):
            best = (ts, df)
    return best


def _market_open(key: str) -> bool:
    return market.market_open("MCX" if key.startswith("MCX") else "NSE")


def _loop():
    from scanner import data
    data._mark(True)                                   # snapshots are background work
    while True:
        try:
            now = time.time()
            todo = {(k, None) for k in DEFAULT_WATCH} | {w for w, t in list(_watch.items()) if now - t <= ACTIVE}
            for key, exp in todo:
                if key.startswith("MCX") or not _market_open(key):  # MCX chains are heavy (built from many quotes):
                    continue                                       # snapshotted only by the view itself
                if exp is None:
                    exps = universe.option_expiries(key)
                    if not exps:
                        continue
                    exp = exps[0]
                last = snapshots(key, exp)
                if last and now - last[-1][0] < SNAP_EVERY - 10:
                    continue
                spot, ch = oi.chain(key, exp)
                add_snapshot(key, exp, ch, min_gap=SNAP_EVERY - 10)
        except Exception:
            pass                                       # rate-limited / network: try again next round
        if _dirty:                                     # write held-back snapshots (e.g. the last ones before the close)
            try:
                with _lock:
                    _save()
            except Exception:
                pass
        time.sleep(10)


def watch(keys: list, expiry: dt.date | None = None):
    """Mark underlyings (and the expiry being viewed) as in use, and make sure the collector runs.
    Called with no keys at start-up: the default indices are always collected in market hours."""
    global _thread
    now = time.time()
    for k in keys:
        _watch[(k, expiry)] = now
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_loop, name="oi-snapshots", daemon=True)
        _thread.start()


# ---------------- analysis ----------------
def _action(d_oi: float, d_px: float) -> str:
    if pd.isna(d_oi) or d_oi == 0:
        return "—"
    if d_oi > 0:
        return "Writing" if (pd.isna(d_px) or d_px <= 0) else "Buying"
    return "Writers exiting" if (not pd.isna(d_px) and d_px > 0) else "Unwinding"


def changes(ch: pd.DataFrame, base: pd.DataFrame | None) -> pd.DataFrame:
    """Per strike: OI now, change in OI and premium vs base, and the action on each side.
    base=None -> vs yesterday (prev_oi / close from the chain itself)."""
    out = pd.DataFrame({"strike": ch.strike})
    for s in ("CE", "PE"):
        now_oi = pd.to_numeric(ch[f"{s}_oi"], errors="coerce")
        now_px = pd.to_numeric(ch[f"{s}_ltp"], errors="coerce")
        if base is None:
            b_oi = pd.to_numeric(ch[f"{s}_prev_oi"], errors="coerce")
            b_px = pd.to_numeric(ch[f"{s}_close"], errors="coerce")
        else:
            m = base.set_index("strike")
            b_oi = ch.strike.map(m[f"{s}_oi"])
            b_px = ch.strike.map(m[f"{s}_ltp"])
        out[f"{s}_oi"] = now_oi.values
        out[f"{s}_doi"] = (now_oi - b_oi).values
        out[f"{s}_dpx"] = (now_px - b_px).values
        out[f"{s}_act"] = [_action(a, b) for a, b in zip(out[f"{s}_doi"], out[f"{s}_dpx"])]
    return out


def summary(chg: pd.DataFrame, spot: float, width: int = 10) -> dict:
    """Near the money: where put / call OI was added or reduced most, and the overall lean.

    Follows the common convention for index options (most open interest is written): put OI added = support,
    call OI added = resistance, call OI reduced = resistance weakening, put OI reduced = support weakening.
    Each strike carries its premium-based tag (Writing / Buying / Writers exiting / Unwinding) for context."""
    ai = int((chg.strike - spot).abs().idxmin())
    near = chg.iloc[max(0, ai - width): ai + width + 1]

    def top(side, added, n=3):
        x = near[near[f"{side}_doi"] > 0] if added else near[near[f"{side}_doi"] < 0]
        x = x.reindex(x[f"{side}_doi"].abs().sort_values(ascending=False).index).head(n)
        return [(float(r.strike), float(r[f"{side}_doi"]), r[f"{side}_act"]) for _, r in x.iterrows()]
    pe_add, ce_add = near.PE_doi.clip(lower=0).sum(), near.CE_doi.clip(lower=0).sum()
    pe_cut, ce_cut = -near.PE_doi.clip(upper=0).sum(), -near.CE_doi.clip(upper=0).sum()
    bull, bear = pe_add + ce_cut, ce_add + pe_cut          # support added + resistance removed vs the opposite
    tilt = ("Bullish" if bull > 1.25 * bear and bull > 0 else "Bearish" if bear > 1.25 * bull and bear > 0
            else "Neutral")
    return dict(put_add=top("PE", True), call_add=top("CE", True), call_cut=top("CE", False), put_cut=top("PE", False),
                pe_add=float(pe_add), ce_add=float(ce_add), pe_cut=float(pe_cut), ce_cut=float(ce_cut), tilt=tilt)


def timeline(key: str, expiry: dt.date, spot: float, width: int = 10) -> pd.DataFrame:
    """Total call vs put OI near the money for each snapshot of the day, with PCR."""
    rows = []
    for ts, df in snapshots(key, expiry):
        ai = int((df.strike - spot).abs().idxmin())
        near = df.iloc[max(0, ai - width): ai + width + 1]
        ce, pe = near.CE_oi.sum(), near.PE_oi.sum()
        rows.append(dict(time=dt.datetime.fromtimestamp(ts), call_oi=ce, put_oi=pe, pcr=pe / ce if ce else np.nan))
    return pd.DataFrame(rows)
