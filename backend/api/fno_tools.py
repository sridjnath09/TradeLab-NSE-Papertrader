"""F&O tools (ideas from Quantsapp's PRO tools, rebuilt on Upstox data with our own published rules):

- Option triggers: where price sits against the biggest call-OI wall (CE wall) and put-OI wall (PE wall) of the nearest
  expiry, and whether writers are still defending them. Scans every F&O index and stock in the background.
- Straddle: the at-the-money straddle (call + put) through the day with its VWAP, the move it implies, and the
  straddle price of every strike (time decay at a glance).
- Built-up cycle: day-by-day futures build-up (long / short build-up, short covering, long unwinding) with streaks.
  Open interest is summed over the live contracts so the monthly roll doesn't look like new positions. Upstox doesn't
  serve expired contracts to this account, so the history starts after the previous monthly expiry and grows daily.
"""
from __future__ import annotations

import calendar
import concurrent.futures as cf
import datetime as dt
import logging
import pickle
import threading
import time

import numpy as np
import pandas as pd
import upstox_client

import market
from api import instruments as ins, live
from api.cache import ttl_cache
from scanner import data, oi, universe
from scanner.universe import CACHE

log = logging.getLogger("fno_tools")


def _v(x, nd=2):
    if x is None:
        return None
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if np.isnan(x) or np.isinf(x) else round(x, nd)


class Job:
    """A background job: runs `fn(progress)` when someone has looked in the last IDLE seconds and the result is older
    than `every` seconds (while markets are open), or has never run. Requests never wait for it."""
    IDLE = 600

    def __init__(self, name: str, fn, every: float):
        self.name, self.fn, self.every = name, fn, every
        self.result, self.asof, self.error, self.busy, self.progress = None, 0.0, None, False, (0, 0)
        self.seen, self.force = 0.0, False
        self._thread = None

    def get(self, force: bool = False) -> dict:
        self.seen = time.time()
        self.force = self.force or force
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._loop, name=f"job-{self.name}", daemon=True)
            self._thread.start()
        return dict(result=self.result, asof=self.asof or None, error=self.error, busy=self.busy,
                    progress=list(self.progress))

    def _loop(self):
        while True:
            now = time.time()
            due = self.result is None or self.force or (live.markets_open() and now - self.asof >= self.every)
            if now - self.seen < self.IDLE and due and data.LIMIT.budget_ok(0.85):
                self.force, self.busy = False, True
                try:
                    self.result, self.asof, self.error = self.fn(self._prog), time.time(), None
                except Exception as e:
                    self.error = f"{type(e).__name__}: {e}"
                    log.warning("%s failed: %s", self.name, self.error)
                finally:
                    self.busy = False
            time.sleep(3)

    def _prog(self, a: int, b: int):
        self.progress = (a, b)


def _option_underlyings() -> list[dict]:
    """F&O indices and stocks with listed options (MCX left out: its chains are built from many quotes)."""
    u = ins.uni()
    out = []
    for r in u[(u.segment.isin(["Index", "Stock"])) & u.fno].itertuples():
        out.append(dict(symbol=r.symbol, segment=r.segment, key=r.key, fut_key=r.fut_key, sector=r.sector))
    return out


# ---------------- option triggers ----------------
NEAR = 1.5        # % distance that counts as "nearing" a wall


def trigger_reading(price: float, ce_wall: float, pe_wall: float, ce_chg: float, pe_chg: float) -> str:
    if price > ce_wall:
        return "Breakout" if ce_chg <= 0 else "Contested breakout"
    if price < pe_wall:
        return "Breakdown" if pe_chg <= 0 else "Contested breakdown"
    if (ce_wall - price) / price * 100 <= NEAR:
        return "Nearing breakout"
    if (price - pe_wall) / price * 100 <= NEAR:
        return "Nearing breakdown"
    return "In range"


UOA_VOL_X, UOA_OI_PCT, UOA_OI_DOUBLE = 3.0, 25.0, 100.0
UOA_MIN_TURNOVER = 5e6       # ₹50 lakh of premium traded at the strike
TRAP_BUFFER = 0.25           # % beyond yesterday's wall before writers count as trapped
TRAPS_FILE = "traps.pkl"     # day -> confirmed traps (entry at that day's close), kept to follow them afterwards


def _num(ch: pd.DataFrame):
    for s in ("CE", "PE"):
        for c in ("oi", "prev_oi", "ltp", "close", "volume"):
            ch[f"{s}_{c}"] = pd.to_numeric(ch[f"{s}_{c}"], errors="coerce").fillna(0)
    return ch


def _action(doi: float, dpx: float) -> str:
    if doi > 0:
        return "Buying" if dpx > 0 else "Writing"
    return "Short covering" if dpx > 0 else "Unwinding"


def _mood(side: str, act: str) -> int:
    """+1 bullish / -1 bearish reading of an option flow."""
    bull = {("CE", "Buying"), ("CE", "Short covering"), ("PE", "Writing"), ("PE", "Unwinding")}
    return 1 if (side, act) in bull else -1


def _scan_symbol(u: dict, prev_close: float | None):
    """One option chain -> (trigger row, unusual-activity rows, trap or None)."""
    exps = universe.option_expiries(u["key"])
    if not exps:
        return None, [], None
    spot, ch = oi.chain(u["key"], exps[0])
    if ch.empty or not spot:
        return None, [], None
    ch = _num(ch.copy())
    chg_pct = (spot / prev_close - 1) * 100 if prev_close else None

    # --- trigger: today's biggest call / put OI anywhere in the chain
    ce = ch.loc[ch.CE_oi.idxmax()]
    pe = ch.loc[ch.PE_oi.idxmax()]
    ce_chg, pe_chg = float(ce.CE_oi - ce.CE_prev_oi), float(pe.PE_oi - pe.PE_prev_oi)
    cw, pw = float(ce.strike), float(pe.strike)
    tot_ce, tot_pe = ch.CE_oi.sum(), ch.PE_oi.sum()
    trig = dict(
        symbol=u["symbol"], segment=u["segment"], sector=u["sector"], expiry=exps[0].isoformat(), price=_v(spot),
        chg=_v(chg_pct), ce_wall=cw, ce_oi=_v(ce.CE_oi, 0), ce_chg=_v(ce_chg, 0),
        ce_chg_pct=_v(100 * ce_chg / ce.CE_prev_oi) if ce.CE_prev_oi else None,
        pe_wall=pw, pe_oi=_v(pe.PE_oi, 0), pe_chg=_v(pe_chg, 0),
        pe_chg_pct=_v(100 * pe_chg / pe.PE_prev_oi) if pe.PE_prev_oi else None,
        dist_ce=_v((cw - spot) / spot * 100), dist_pe=_v((spot - pw) / spot * 100),
        pcr=_v(tot_pe / tot_ce) if tot_ce else None, reading=trigger_reading(spot, cw, pw, ce_chg, pe_chg))

    # --- unusual activity: volume far above neighbouring strikes, with a real change in open interest
    ai = int((ch.strike - spot).abs().idxmin())
    near = ch.iloc[max(0, ai - 12): ai + 13]
    uoa = []
    for s in ("CE", "PE"):
        vols = near[f"{s}_volume"]
        med = float(vols[vols > 0].median()) if (vols > 0).any() else 0.0
        total = tot_ce if s == "CE" else tot_pe
        for x in near.itertuples():
            vol, o, po, ltp, pc = (getattr(x, f"{s}_volume"), getattr(x, f"{s}_oi"), getattr(x, f"{s}_prev_oi"),
                                   getattr(x, f"{s}_ltp"), getattr(x, f"{s}_close"))
            if not vol or not po or not ltp or not med:
                continue
            doi_pct = (o / po - 1) * 100
            vol_x = vol / med
            if not ((vol_x >= UOA_VOL_X and doi_pct >= UOA_OI_PCT) or (doi_pct >= UOA_OI_DOUBLE and o - po >= 0.01 * total)):
                continue
            if vol * ltp < UOA_MIN_TURNOVER:
                continue
            act = _action(o - po, ltp - pc)
            uoa.append(dict(score=_v(min(vol_x, 20) * (1 + min(doi_pct, 500) / 100), 1), symbol=u["symbol"], segment=u["segment"], expiry=exps[0].isoformat(), strike=float(x.strike),
                            side=s, ltp=_v(ltp), prem_chg=_v((ltp / pc - 1) * 100) if pc else None, volume=_v(vol, 0),
                            vol_x=_v(vol_x, 1), oi=_v(o, 0), oi_chg_pct=_v(doi_pct, 1), turnover_cr=_v(vol * ltp / 1e7, 2),
                            moneyness=_v((x.strike / spot - 1) * 100, 2), action=act, mood=_mood(s, act), spot=_v(spot)))
    uoa = sorted(uoa, key=lambda r: -r["score"])[:3]                     # at most 3 per symbol

    # --- trap: yesterday's biggest wall near the price (within twice the expected move) broken today
    atm = ch.iloc[ai]
    move = (atm.CE_ltp + atm.PE_ltp) / spot if spot else 0.02
    band = float(np.clip(2 * move, 0.01, 0.05)) * spot
    step = float(ch.strike.diff().median() or 0)
    zone = ch[(ch.strike - spot).abs() <= band + step]
    trap = None
    if len(zone) and chg_pct is not None and prev_close:
        cwy = zone.loc[zone.CE_prev_oi.idxmax()]
        pwy = zone.loc[zone.PE_prev_oi.idxmax()]
        if prev_close <= cwy.strike < spot / (1 + TRAP_BUFFER / 100) and cwy.CE_prev_oi > 0:
            trap = dict(side="Call writers trapped", dir=1, wall=float(cwy.strike), wall_oi=_v(cwy.CE_prev_oi, 0),
                        still_open=_v(100 * cwy.CE_oi / cwy.CE_prev_oi, 0), beyond=_v((spot / cwy.strike - 1) * 100))
        elif prev_close >= pwy.strike > spot / (1 - TRAP_BUFFER / 100) and pwy.PE_prev_oi > 0:
            trap = dict(side="Put writers trapped", dir=-1, wall=float(pwy.strike), wall_oi=_v(pwy.PE_prev_oi, 0),
                        still_open=_v(100 * pwy.PE_oi / pwy.PE_prev_oi, 0), beyond=_v((1 - spot / pwy.strike) * 100))
        if trap:
            trap.update(symbol=u["symbol"], segment=u["segment"], expiry=exps[0].isoformat(), price=_v(spot), chg=_v(chg_pct))
    return trig, uoa, trap


def _last_session_day(now: dt.datetime) -> dt.date:
    """The NSE session whose closing data we are looking at (weekends skipped; exchange holidays aren't known)."""
    d = now.date()
    if now.weekday() >= 5 or now.time() < dt.time(9, 15):
        d -= dt.timedelta(days=1)
        while d.weekday() >= 5:
            d -= dt.timedelta(days=1)
    return d


def _record_traps(traps: list[dict], prices: dict) -> list[dict]:
    """After the close, keep today's traps as confirmed; return the last 15 sessions' confirmed traps with their return
    since the signal (positive = the trap worked in its direction)."""
    f = CACHE / TRAPS_FILE
    try:
        store = pickle.loads(f.read_bytes()) if f.exists() else {}
    except Exception:
        store = {}
    now = dt.datetime.now()
    today = now.date().isoformat()
    session = _last_session_day(now).isoformat()
    if not market.market_open("NSE") and session not in store and traps:
        store[session] = [dict(t, entry=t["price"]) for t in traps]
        for old in sorted(store)[:-30]:
            store.pop(old)
        CACHE.mkdir(exist_ok=True)
        tmp = f.with_suffix(".tmp")
        tmp.write_bytes(pickle.dumps(store))
        tmp.replace(f)
        import cachesync
        cachesync.changed(TRAPS_FILE)
    hist = []
    for day in sorted(store, reverse=True)[:15]:
        for t in store[day]:
            px_now = prices.get(t["symbol"])
            ret = (px_now / t["entry"] - 1) * 100 * t["dir"] if px_now and t.get("entry") else None
            sessions = int(np.busday_count(day, today)) if day < today else 0
            hist.append(dict(t, day=day, now=_v(px_now), ret=_v(ret), sessions=sessions))
    return hist


def _run_option_scan(progress) -> dict:
    us = _option_underlyings()
    try:
        prev = {k: (q or {}).get("prev_close") for k, q in data.quotes([u["key"] for u in us]).items()}
    except data.Throttled:
        raise
    except Exception:
        prev = {}
    trig, uoa, traps, done = [], [], [], 0
    with cf.ThreadPoolExecutor(4) as ex:
        futs = {ex.submit(_scan_symbol, u, prev.get(u["key"])): u for u in us}
        for f in cf.as_completed(futs):
            done += 1
            progress(done, len(us))
            try:
                t, a, tr = f.result()
            except data.Throttled:
                raise
            except Exception as e:
                log.debug("option scan %s: %s", futs[f]["symbol"], e)
                continue
            if t:
                trig.append(t)
            uoa += a
            if tr:
                traps.append(tr)
    prices = {t["symbol"]: t["price"] for t in trig}
    open_now = market.market_open("NSE")
    for t in traps:
        t["stage"] = "Forming" if open_now else "Confirmed"
    return dict(triggers=sorted(trig, key=lambda r: r["symbol"]), uoa=sorted(uoa, key=lambda r: -r["score"]),
                traps=sorted(traps, key=lambda r: -abs(r["beyond"] or 0)), trap_history=_record_traps(traps, prices),
                market_open=open_now)


OPTION_SCAN = Job("option-scan", _run_option_scan, every=900)


# ---------------- straddle ----------------
def _session(df: pd.DataFrame, day: dt.date) -> pd.DataFrame:
    return df[df.index.date == day] if len(df) else df


@ttl_cache(30)
def straddle(symbol: str, expiry: str | None, minutes: int = 5) -> dict:
    r = ins.row(symbol)
    if not r or r["segment"] == "Commodity":
        raise ValueError("Straddle charts are available for NSE/BSE indices and F&O stocks")
    exps = universe.option_expiries(r["key"])[:6]
    if not exps:
        raise ValueError("No options listed for this instrument")
    exp = dt.date.fromisoformat(expiry) if expiry and dt.date.fromisoformat(expiry) in exps else exps[0]
    spot, ch = oi.chain(r["key"], exp)
    ch = ch.copy()
    for c in ("CE_ltp", "PE_ltp", "CE_close", "PE_close", "CE_iv", "PE_iv"):
        ch[c] = pd.to_numeric(ch[c], errors="coerce")
    under = data.intraday(r["key"], minutes, 3, ttl=60)
    if under.empty:
        raise ValueError("No intraday candles yet")
    day = under.index[-1].date()
    under = _session(under, day)
    strikes = ch.strike.values

    def nearest(px):
        return float(strikes[int(np.abs(strikes - px).argmin())])
    fixed_k = nearest(float(under.open.iloc[0]))
    rolling_ks = [nearest(float(c)) for c in under.close]
    need = list(dict.fromkeys([fixed_k] + rolling_ks + [nearest(spot)]))[:10]
    legs: dict[float, tuple[pd.DataFrame, pd.DataFrame]] = {}
    for k in need:
        row = ch[ch.strike == k].iloc[0]
        try:
            legs[k] = (_session(data.intraday(row.CE_key, minutes, 3, ttl=60), day),
                       _session(data.intraday(row.PE_key, minutes, 3, ttl=60), day))
        except data.Throttled:
            raise
        except Exception:
            continue

    def series(k):
        if k not in legs:
            return None
        c, p = legs[k]
        j = c[["close", "volume"]].join(p[["close", "volume"]], lsuffix="_c", rsuffix="_p", how="inner")
        return j.assign(px=j.close_c + j.close_p, vol=j.volume_c + j.volume_p)
    fx = series(fixed_k)
    out_t = []
    if fx is not None and len(fx):
        vwap = (fx.px * fx.vol).cumsum() / fx.vol.replace(0, np.nan).cumsum()
        roll = {}
        for t, k in zip(under.index, rolling_ks):
            s = series(k)
            if s is not None and t in s.index:
                roll[t] = float(s.px.loc[t])
        for t in fx.index:
            out_t.append(dict(t=int((t - pd.Timestamp("1970-01-01")) / pd.Timedelta(seconds=1)), fixed=_v(fx.px.loc[t]),
                              vwap=_v(vwap.loc[t]), rolling=_v(roll.get(t)),
                              spot=_v(under.close.loc[t]) if t in under.index else None))
    atm = nearest(spot)
    arow = ch[ch.strike == atm].iloc[0]
    st = float((arow.CE_ltp or 0) + (arow.PE_ltp or 0))
    ai = int(np.abs(strikes - spot).argmin())
    table = []
    for x in ch.iloc[max(0, ai - 8): ai + 9].itertuples():
        px, prev = (x.CE_ltp or 0) + (x.PE_ltp or 0), (x.CE_close or 0) + (x.PE_close or 0)
        table.append(dict(strike=float(x.strike), ce=_v(x.CE_ltp), pe=_v(x.PE_ltp), straddle=_v(px), pct=_v(100 * px / spot),
                          chg=_v(px - prev) if prev else None, iv=_v(np.nanmean([x.CE_iv, x.PE_iv]), 1),
                          lower=_v(x.strike - px), upper=_v(x.strike + px)))
    return dict(symbol=symbol, expiry=exp.isoformat(), expiries=[e.isoformat() for e in exps], day=day.isoformat(),
                spot=_v(spot), atm=atm, fixed_strike=fixed_k, straddle=_v(st), move_pct=_v(100 * st / spot),
                lower=_v(atm - st), upper=_v(atm + st), iv=_v(np.nanmean([arow.CE_iv, arow.PE_iv]), 1),
                minutes=minutes, series=out_t, table=table)


# ---------------- built-up cycle ----------------
HIST_FILE = "fut_hist.pkl"          # (contract key, day fetched) -> daily candles with OI


def _prev_expiry(front: dt.date) -> dt.date:
    """The previous monthly expiry of the same series: the same weekday, last one of the previous month."""
    y, m = (front.year, front.month - 1) if front.month > 1 else (front.year - 1, 12)
    last = dt.date(y, m, calendar.monthrange(y, m)[1])
    while last.weekday() != front.weekday():
        last -= dt.timedelta(days=1)
    return last


_hist_lock = threading.Lock()


def _hist(key: str, store: dict) -> pd.DataFrame:
    today = dt.date.today()
    hit = store.get(key)
    if hit and hit[0] == today and (hit[2] or not live.markets_open()):
        return hit[1]
    r = data._call(upstox_client.HistoryV3Api(data.client()).get_historical_candle_data1, key, "days", 1,
                   today.isoformat(), (today - dt.timedelta(days=60)).isoformat())
    df = data._frame(r.data.candles)
    store[key] = (today, df, dt.datetime.now().hour >= 18)      # after the evening update the day is final
    return df


def _cycle_for(root: str, cons: list[dict], hist: dict, q: dict) -> dict | None:
    front, nxt = cons[0], (cons[1] if len(cons) > 1 else None)
    start = _prev_expiry(front["expiry"])
    frames = {c["key"]: hist.get(c["key"]) for c in (front, nxt) if c}
    f = frames.get(front["key"])
    if f is None or f.empty:
        return None
    days = sorted({d for df in frames.values() if df is not None for d in df.index.normalize() if d.date() > start})
    rows = []
    for d in days:
        price = f.close.get(d)
        oi_sum = sum(float(df.oi.get(d, 0) or 0) for df in frames.values() if df is not None)
        if price is not None and oi_sum:
            rows.append((d.date(), float(price), oi_sum))
    # today from live quotes (historical daily bars arrive after the close)
    fq = q.get(front["key"]) or {}
    today = dt.date.today()
    if fq.get("ltp") and fq.get("oi") and today.weekday() < 5 and (not rows or rows[-1][0] < today) and live.markets_open():
        oi_now = sum(float((q.get(c["key"]) or {}).get("oi") or 0) for c in (front, nxt) if c)
        rows.append((today, float(fq["ltp"]), oi_now))
    out = []
    for (d0, p0, o0), (d1, p1, o1) in zip(rows, rows[1:]):
        pc, oc = (p1 / p0 - 1) * 100, (o1 / o0 - 1) * 100
        out.append(dict(day=d1.isoformat(), label=oi.buildup(pc, oc), price_chg=_v(pc), oi_chg=_v(oc)))
    if not out:
        return None
    side = lambda lab: oi.BUILDUP_DIR.get(lab, 0)
    streak = 1
    for a in reversed(out[:-1]):
        if a["label"] != out[-1]["label"]:
            break
        streak += 1
    flip = next((b["day"] for a, b in zip(reversed(out[:-1]), reversed(out)) if side(a["label"]) != side(b["label"])), None)
    mix = {lab: sum(1 for x in out if x["label"] == lab) for lab in oi.BUILDUP_DIR}
    return dict(root=root, label=out[-1]["label"], streak=streak, last_flip=flip, mix=mix, days=out[-20:],
                since=start.isoformat(), price=_v(rows[-1][1]))


def _run_cycle(progress) -> list[dict]:
    fl = ins.futures_list()
    shown = {universe.INDICES[s] for s in universe.SHOWN_INDICES}
    roots = [(root, cons, "Index") for root, cons in fl["Index futures"].items() if root in shown] + \
            [(root, cons, "Stock") for root, cons in fl["Stock futures"].items()]
    f = CACHE / HIST_FILE
    with _hist_lock:
        try:
            store = pickle.loads(f.read_bytes()) if f.exists() else {}
        except Exception:
            store = {}
    keys = [c["key"] for _, cons, _ in roots for c in cons[:2]]
    hist, done = {}, 0
    with cf.ThreadPoolExecutor(4) as ex:
        futs = {ex.submit(_hist, k, store): k for k in keys}
        for fu in cf.as_completed(futs):
            done += 1
            progress(done, len(keys))
            try:
                hist[futs[fu]] = fu.result()
            except data.Throttled:
                raise
            except Exception:
                pass
    with _hist_lock:
        CACHE.mkdir(exist_ok=True)
        tmp = f.with_suffix(".tmp")
        tmp.write_bytes(pickle.dumps(store))
        tmp.replace(f)
    import cachesync
    cachesync.changed(HIST_FILE)
    q = data.quotes(keys) if live.markets_open() else {}
    rev = {v: k for k, v in universe.INDICES.items()}
    out = []
    for root, cons, seg in roots:
        try:
            r = _cycle_for(root, cons, hist, q)
        except Exception:
            r = None
        if r:
            r.update(symbol=rev.get(root, root) if seg == "Index" else root, segment=seg)
            out.append(r)
    return out


CYCLE = Job("built-up-cycle", _run_cycle, every=1800)
