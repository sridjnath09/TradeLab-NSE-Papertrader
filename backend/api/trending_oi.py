"""Trending OI: how call and put open interest near the money builds through the day, interval by interval.

For the strikes around ATM (ATM ± width) of one expiry, every `interval` minutes:
  change in call OI / put OI = OI now − OI at the previous session's close, summed over the selected strikes
  OI difference              = put change − call change   (> 0: put writers adding faster = support = bullish lean)
  strength                   = difference ÷ the larger of the two changes, in %, capped at ±100 (how one-sided the
                               writing is; 100 = one side adding while the other is flat or unwinding)
  change in direction        = difference now − difference one interval earlier (and as a % of it)
  net PCR                    = put OI ÷ call OI on the selected strikes
  day high/low break         = the underlying (or the OI difference) going past its high/low so far that day
  flow (last ~30 min)        = the same difference/strength over a rolling window, so a turn shows even while the
                               day's lead since yesterday is still on the other side. It only counts when its gap is at
                               least FLOW_MIN of the day's positioning (filters noise)
  sentiment                  = the day's lean, unless the recent flow points the other way AND price has moved that way
                               (≥ TURN_PRICE over the window): then "Turning bearish/bullish", which holds through quiet
                               stretches until the flow points back (no flicker). Without the price check a dead range
                               can flag a turn that isn't there (7 Dec 14:00-14:40).
  breakout                   = a coiled market starting to move: price in a tight range for the previous 90 min
                               (≤ SQUEEZE × a day's 1σ move from the ATM IV), then a strong, counted flow (≥ BREAK_FLOW)
                               with the OI difference making a new day high (up) / low (down). "ahead" = the OI broke
                               before price broke its own day high/low; "both" = calls covering and puts adding (or the
                               reverse). A background watcher raises a live alert for the shown indices.
Rows are labelled by the interval's START, like candles ("09:30" = 09:30–09:35 on 5 min); OI is as of its end.
Built from 1-minute candles with OI (Upstox), so past sessions of live contracts can be replayed too.
Option writers are usually the stronger hands, which is why their side is read as the market's lean. This is a
reading of positioning, not a forecast; treat it as analysis, not financial advice."""
from __future__ import annotations

import datetime as dt
import logging
import time

import numpy as np
import pandas as pd

import market
from api import instruments as ins
from api.cache import swr_cache, ttl_cache
from scanner import data

log = logging.getLogger("trending_oi")
INTERVALS = (3, 5, 10, 15, 30, 60)
STRONG, WEAK = 25.0, 10.0           # strength % bands
FLOW_MINUTES, FLOW_MIN = 30, 0.03   # rolling flow window; minimum size vs the day's positioning to count
TURN_PRICE = 0.001                  # price must have moved 0.1% the flow's way over the window to call a turn
SQUEEZE_MINUTES, SQUEEZE = 90, 0.35 # look-back for the tight range; its max size as a share of a day's 1σ move
BREAK_FLOW = 60.0                   # flow strength (%) that counts as a breakout trigger


def _open_close(mcx: bool, day: dt.date) -> tuple[dt.datetime, dt.datetime]:
    if mcx:
        return dt.datetime.combine(day, dt.time(9, 0)), dt.datetime.combine(day, market.mcx_close(day))
    return dt.datetime.combine(day, dt.time(9, 15)), dt.datetime.combine(day, dt.time(15, 30))


def _label(strength: float) -> str:
    a = abs(strength)
    side = "Bullish" if strength > 0 else "Bearish"
    return "Neutral" if a < WEAK else (f"Strong {side.lower()}" if a >= STRONG else side)


@ttl_cache(10)
def trending(symbol: str, expiry: str | None = None, day: str | None = None, interval: int = 10, width: int = 7) -> dict:
    if interval not in INTERVALS:
        raise ValueError(f"Interval must be one of {INTERVALS}")
    width = max(2, min(int(width), 15))
    if day is None:
        _viewed[(symbol, expiry, width)] = time.time()   # keep this one refreshed as each minute candle closes
        _ensure_live()
    x = _inputs(symbol, expiry, day, width)       # the slow part (chain + minute candles), shared by every interval
    r, exps, exp, sessions, d, notice, prev, t0, t1, u, ref, sel, keys, squeeze_pts, frames = (x[k] for k in (
        "r", "exps", "exp", "sessions", "d", "notice", "prev", "t0", "t1", "u", "ref", "sel", "keys", "squeeze_pts", "frames"))
    return _build(symbol, interval, width, r, exps, exp, sessions, d, notice, prev, t0, t1, u, ref, sel, keys, squeeze_pts,
                  frames, x["fetched"])


@swr_cache(45, 1800)
def _inputs(symbol: str, expiry: str | None, day: str | None, width: int, candle_ttl: float = 60) -> dict:
    """Everything that needs Upstox: kept 45 s, then served while a background refresh runs (up to 30 min old), so
    switching interval or coming back to the tab doesn't wait on ~30 candle downloads. While a live view is open,
    `_live_loop` refreshes it right after every minute candle closes (candle_ttl=0: no stale candle cache)."""
    fetched = dt.datetime.now()
    r = ins.row(symbol)
    if not r:
        raise ValueError("Unknown instrument")
    if r["segment"] == "Stock":
        raise ValueError("Trending OI covers indices and MCX, not stocks")
    key = ins.option_key(r)
    mcx = r["segment"] == "Commodity"
    exps = ins.expiries(key)[:6]
    if not exps:
        raise ValueError("No options listed for this instrument")
    exp = dt.date.fromisoformat(expiry) if expiry and dt.date.fromisoformat(expiry) in exps else exps[0]
    spot, chain = ins.chain(key, exp)
    if not chain:
        raise ValueError("Empty option chain")

    under_key = market.chain_underlying(key, exp)[0] if mcx else r["key"]
    under = data.intraday(under_key, 1, 7, ttl=candle_ttl)
    if under.empty:
        raise ValueError("No intraday prices yet")
    sessions = sorted({d for d in under.index.date})[-6:]
    d = dt.date.fromisoformat(day) if day and dt.date.fromisoformat(day) in sessions else sessions[-1]
    # Upstox publishes the previous session's minute candles some time after midnight: say so instead of quietly
    # showing an older day (and the options' OI against the wrong base)
    expected = data.prev_weekday(dt.date.today())
    notice = None
    if not day and sessions[-1] < expected and dt.date.today() not in sessions:
        notice = (f"Upstox hasn't published {expected:%a %d %b}'s minute data yet (it usually appears in the early morning), "
                  f"so this shows {sessions[-1]:%a %d %b}. It will update by itself once the data is out.")
    prev = sessions[sessions.index(d) - 1] if sessions.index(d) > 0 else None
    t0, t1 = _open_close(mcx, d)
    u = under[(under.index >= t0) & (under.index < t1)]
    if u.empty:
        raise ValueError("No prices for that session")

    # strikes: ATM ± width around the session's opening price (fixed for the day, like a watchlist of strikes)
    ref = float(u.open.iloc[0])
    strikes = [float(x["strike"]) for x in chain]
    ai = int(np.argmin([abs(k - ref) for k in strikes]))
    sel = chain[max(0, ai - width): ai + width + 1]
    keys = {(float(x["strike"]), s): (x.get(s) or {}).get("key") for x in sel for s in ("CE", "PE")}
    atm_row = chain[min(range(len(chain)), key=lambda i: abs(float(chain[i]["strike"]) - spot))]
    ivs = [float((atm_row.get(s) or {}).get("iv") or 0) for s in ("CE", "PE")]
    iv = (sum(ivs) / len([v for v in ivs if v]) if any(ivs) else 0) / 100
    squeeze_pts = SQUEEZE * ref * (iv / np.sqrt(252) if iv else 0.008)
    frames = data.intraday_many([k for k in keys.values() if k], 1, 7, ttl=candle_ttl)
    return dict(r=r, exps=exps, exp=exp, sessions=sessions, d=d, notice=notice, prev=prev, t0=t0, t1=t1, u=u, ref=ref, sel=sel,
                keys=keys, squeeze_pts=squeeze_pts, frames=frames, fetched=fetched)


def _build(symbol, interval, width, r, exps, exp, sessions, d, notice, prev, t0, t1, u, ref, sel, keys, squeeze_pts, frames,
           fetched) -> dict:
    grid_end = min(t1, u.index[-1].to_pydatetime() + dt.timedelta(minutes=1))
    stamps = []
    t = t0 + dt.timedelta(minutes=interval)
    while t <= grid_end:
        stamps.append(t); t += dt.timedelta(minutes=interval)
    if not stamps or stamps[-1] < grid_end:
        stamps.append(grid_end)                                       # the interval in progress (live)

    def positive(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
        m = df.oi.to_numpy(float) > 0
        return df.index.to_numpy()[m], df.oi.to_numpy(float)[m]

    def oi_at(pos: tuple, ts) -> np.ndarray:
        """OI of the last candle (with OI) strictly before each time in ts; NaN where there is none. One sorted
        search per contract instead of a pandas filter per time (this loop was most of the page's CPU)."""
        t, v = pos
        i = np.searchsorted(t, np.asarray(ts, dtype="datetime64[ns]"), side="left") - 1
        return np.where(i >= 0, v[np.clip(i, 0, None)] if len(v) else np.nan, np.nan)

    call_chg = np.zeros(len(stamps)); put_chg = np.zeros(len(stamps))
    call_oi = np.zeros(len(stamps)); put_oi = np.zeros(len(stamps))
    per_strike = []
    for (k, s), ik in keys.items():
        df = frames.get(ik)
        if df is None or df.empty:
            continue
        pos = positive(df)
        base = float(oi_at(pos, [dt.datetime.combine(prev, dt.time(23, 59))])[0]) if prev else np.nan
        base = None if np.isnan(base) else base
        if base is None:
            day_oi = df.oi[(df.index >= t0) & (df.index < t1) & (df.oi > 0)]
            base = float(day_oi.iloc[0]) if len(day_oi) else None
        if base is None:
            continue
        vals = oi_at(pos, stamps)
        vals = np.where(np.isnan(vals), base, vals)
        (call_chg if s == "CE" else put_chg)[:] += vals - base
        (call_oi if s == "CE" else put_oi)[:] += vals
        per_strike.append(dict(strike=k, side=s, base=base, now=float(vals[-1]), chg=float(vals[-1] - base)))

    W = max(2, round(FLOW_MINUTES / interval))                       # intervals in the flow window
    rows, best, worst = [], -np.inf, np.inf
    turning = 0                                                      # +1 turning bullish, −1 turning bearish, 0 none
    last_break = {1: None, -1: None}
    day_hi = day_lo = None
    prev_diff = None
    for i, ts in enumerate(stamps):
        seg = u[u.index < ts]
        bar = seg[seg.index >= (stamps[i - 1] if i else t0)]
        ltp = float(seg.close.iloc[-1]) if len(seg) else None
        hl = None
        if len(bar) and day_hi is not None:                          # first minute inside the bar past the day's high/low
            up, dn = bar[bar.high > day_hi], bar[bar.low < day_lo]
            first = min([x.index[0] for x in (up, dn) if len(x)], default=None)
            if first is not None:
                kind = "high" if len(up) and up.index[0] == first else "low"
                hl = dict(kind=kind, level=day_hi if kind == "high" else day_lo, at=first.strftime("%H:%M"))
        if len(bar):
            day_hi = max(day_hi or -np.inf, float(bar.high.max())); day_lo = min(day_lo or np.inf, float(bar.low.min()))
        c, p = float(call_chg[i]), float(put_chg[i])
        diff = p - c
        big = max(abs(c), abs(p))
        strength = float(np.clip(100 * diff / big, -100, 100)) if big else 0.0
        dchg = None if prev_diff is None else diff - prev_diff
        dpct = None if prev_diff in (None, 0) else 100 * dchg / abs(prev_diff)
        oi_break = None
        if i:
            oi_break = "high" if diff > best else "low" if diff < worst else None
        best, worst = max(best, diff), min(worst, diff)
        start = stamps[i - 1] if i else t0
        j = i - W
        fc = c - (float(call_chg[j]) if j >= 0 else 0.0)
        fp = p - (float(put_chg[j]) if j >= 0 else 0.0)
        fd, fbig = fp - fc, max(abs(fc), abs(fp))
        fstr = float(np.clip(100 * fd / fbig, -100, 100)) if fbig else 0.0
        counts = abs(fd) >= FLOW_MIN * max(abs(diff), abs(c), abs(p), 1.0)
        flow_label = _label(fstr) if counts else "Neutral"
        day_label = _label(strength)
        ds, fs = _side(day_label), _side(flow_label)
        p_then = rows[j]["ltp"] if j >= 0 else ref
        p_move = (ltp / p_then - 1) if ltp and p_then else 0.0
        if not ds or (fs and fs == ds):
            turning = 0                                              # flow back with the day's lean (or no lean): reset
        elif fs and fs != ds and p_move * fs >= TURN_PRICE:
            turning = fs                                             # a counted flow against the lean, price agreeing
        # a quiet (uncounted) window keeps the previous state
        sentiment = day_label if not ds else ("Turning bullish" if turning > 0 else "Turning bearish" if turning < 0 else day_label)
        if not ds:
            sentiment = flow_label if fs else day_label
        # breakout: tight range for the last SQUEEZE_MINUTES, then a strong counted flow + OI difference day break
        breakout = None
        look = u[(u.index >= start - dt.timedelta(minutes=SQUEEZE_MINUTES)) & (u.index < start)]
        if i and counts and abs(fstr) >= BREAK_FLOW and len(look) >= 0.8 * SQUEEZE_MINUTES:
            rng = float(look.high.max() - look.low.min())
            dirn = 1 if fstr > 0 else -1
            prev_b = last_break[dirn]
            if rng <= squeeze_pts and oi_break == ("high" if dirn > 0 else "low") and (prev_b is None or (ts - prev_b).total_seconds() >= 1800):
                last_break[dirn] = ts
                breakout = dict(dir="up" if dirn > 0 else "down", range_lo=float(look.low.min()), range_hi=float(look.high.max()), range_pts=rng,
                                ahead=not (hl and hl["kind"] == ("high" if dirn > 0 else "low")),
                                both=bool((fc < 0 < fp) if dirn > 0 else (fp < 0 < fc)), flow=fstr, call=fc, put=fp)
        rows.append(dict(time=start.strftime("%H:%M"), end=ts.strftime("%H:%M"), ltp=ltp, breakout=breakout, price_break=hl, call_chg=c, put_chg=p, diff=diff, strength=strength,
                         dchg=dchg, dchg_pct=dpct, pcr=float(put_oi[i] / call_oi[i]) if call_oi[i] else None, oi_break=oi_break,
                         flow=dict(call=fc, put=fp, diff=fd, strength=fstr, label=flow_label, counts=bool(counts)),
                         day_sentiment=day_label, sentiment=sentiment,
                         live=bool(i == len(stamps) - 1 and ts < t1 and d == dt.date.today())))
        prev_diff = diff

    per_strike.sort(key=lambda x: (x["strike"], x["side"]))
    return dict(symbol=symbol, segment=r["segment"], root=ins.root(r["symbol"], r["segment"]), expiry=exp.isoformat(),
                expiries=[e.isoformat() for e in exps], day=d.isoformat(), sessions=[s.isoformat() for s in sessions][::-1],
                base_day=prev.isoformat() if prev else None, interval=interval, width=width, strikes=[float(x["strike"]) for x in sel],
                spot=float(u.close.iloc[-1]), open=ref, rows=rows[::-1], per_strike=per_strike, summary=_summary(rows),
                flow_minutes=W * interval, squeeze_pts=squeeze_pts, notice=notice,
                as_of=fetched.strftime("%H:%M:%S"))


def _side(label: str) -> int:
    return 1 if "ullish" in label else -1 if "earish" in label else 0


def _turn(rows: list[dict]) -> dict | None:
    """When the current "Turning …" state began, and how far the day's lead has come off its peak."""
    last = rows[-1]
    if not last["sentiment"].startswith("Turning"):
        return None
    f = 1 if last["sentiment"].endswith("bullish") else -1
    i = len(rows) - 1
    while i > 0 and rows[i - 1]["sentiment"] == last["sentiment"]:
        i -= 1
    peak_i = max(range(len(rows)), key=lambda k: rows[k]["diff"] * _side(last["day_sentiment"]))
    return dict(at=rows[i]["time"], dir="bearish" if f < 0 else "bullish", peak_at=rows[peak_i]["time"], peak=rows[peak_i]["diff"],
                call=last["flow"]["call"], put=last["flow"]["put"])


def _summary(rows: list[dict]) -> dict:
    """Plain reading of the latest rows: lean, strength and whether the lean is building or fading."""
    if not rows:
        return {}
    last = rows[-1]
    recent = [r["dchg"] for r in rows[-3:] if r["dchg"] is not None]
    trend = float(np.sum(recent)) if recent else 0.0
    lean = last["diff"]
    moving = bool(recent) and abs(trend) >= 0.03 * abs(lean)          # ignore drift under 3% of the gap
    building = moving and trend * lean > 0                           # the gap widening in the direction of the lean
    fading = moving and not building
    side = "put" if lean > 0 else "call"
    other = "call" if lean > 0 else "put"
    lab = last["sentiment"]
    if lab == "Neutral":
        text = "Call and put writing are roughly balanced near the money: no clear lean yet."
        bias = "Neutral"
    else:
        text = (f"{side.capitalize()} writers have added {abs(lean):,.0f} more OI than {other} writers since the last close "
                f"({abs(last['strength']):.0f}% one-sided), so the lean is {'bullish (support building)' if lean > 0 else 'bearish (resistance building)'}. ")
        text += ("Over the last intervals the gap kept widening: the lean is strengthening." if building else
                 "Over the last intervals the gap has been shrinking: the lean is fading, watch for a turn." if fading else
                 "Over the last intervals the gap has held steady.")
        bias = ("Bullish" if lean > 0 else "Bearish") + (", strengthening" if building else ", weakening" if fading else ", steady")
    turn = _turn(rows)
    if turn:
        act = lambda side, x: f"{side} writers {'added' if x >= 0 else 'cut'} {abs(x):,.0f}"
        text = (f"Turned {turn['dir']} around {turn['at']}: in the last 30 minutes {act('call', turn['call'])} and {act('put', turn['put'])}, "
                f"tilting the balance {turn['dir']}. The day's {'put' if lean > 0 else 'call'} lead since yesterday peaked at {turn['peak_at']} "
                f"({abs(turn['peak']):,.0f}) and is now {abs(lean):,.0f}, so the earlier {'bullish' if lean > 0 else 'bearish'} positioning is being unwound.")
        bias = f"Turning {turn['dir']} (day lean still {'bullish' if lean > 0 else 'bearish'})"
    bo = next((r for r in reversed(rows[-4:]) if r.get("breakout")), None)          # a breakout in the last few rows
    if bo:
        b = bo["breakout"]; up = b["dir"] == "up"
        text = (f"Breakout {'up' if up else 'down'} at {bo['time']}: after {SQUEEZE_MINUTES} min in a {b['range_pts']:,.0f}-point range "
                f"({b['range_lo']:,.0f}–{b['range_hi']:,.0f}), {'put' if up else 'call'} writers are piling in"
                + (f" while {'call' if up else 'put'} writers cover" if b["both"] else "")
                + f" ({b['flow']:+.0f}% flow), and the OI lead made a new day {'high' if up else 'low'}"
                + (" before price broke its own." if b["ahead"] else ".") + " " + text)
        bias = f"Breakout {'up' if up else 'down'}"
    flips = sum(1 for a, b in zip(rows, rows[1:]) if (a["diff"] > 0) != (b["diff"] > 0))
    price_chg = (rows[-1]["ltp"] - rows[0]["ltp"]) if rows[0]["ltp"] and rows[-1]["ltp"] else None
    agree = None if price_chg is None or lab == "Neutral" else (price_chg > 0) == (lean > 0)
    day_bos = [dict(time=r["time"], dir=r["breakout"]["dir"], ltp=r["ltp"]) for r in rows if r.get("breakout")]
    return dict(bias=bias, sentiment=last["sentiment"], turn=turn, breakout=bo and dict(time=bo["time"], **bo["breakout"]), breakouts=day_bos, flow=last["flow"], strength=last["strength"], diff=lean, trend=trend, building=building, fading=fading, text=text,
                flips=flips, pcr=last["pcr"], price_agrees=agree,
                bullish_rows=sum(r["diff"] > 0 for r in rows), bearish_rows=sum(r["diff"] < 0 for r in rows))


# ---------------- live refresh: fresh data as each minute candle closes ----------------
VIEW_TTL = 120                    # a live view counts as open while polled in the last 2 minutes
PUBLISH_LAG = 8                   # seconds after the minute until Upstox has the closed 1-minute candle
_viewed: dict = {}                # (symbol, expiry, width) -> last time a live view asked for it
_live_thread = None


def _is_open(symbol: str) -> bool:
    r = ins.row(symbol)
    return bool(r) and market.market_open("MCX" if r["segment"] == "Commodity" else "NSE")


def _latest_minute(x: dict) -> dt.datetime | None:
    u = x.get("u")
    return u.index[-1].to_pydatetime() if u is not None and len(u) else None


def refresh_live(now: dt.datetime | None = None) -> list[tuple]:
    """Refresh each open live view once just after every minute closes (fetched before minute + PUBLISH_LAG), and
    once more 20 s later if that minute's candle wasn't published yet. Returns the keys refreshed."""
    now = now or dt.datetime.now()
    boundary = now.replace(second=0, microsecond=0)
    if (now - boundary).total_seconds() < PUBLISH_LAG:
        return []
    closed = boundary - dt.timedelta(minutes=1)                       # start of the last completed minute
    done = []
    for k, seen in list(_viewed.items()):
        if time.time() - seen > VIEW_TTL:
            _viewed.pop(k, None)
            continue
        symbol, expiry, width = k
        if not _is_open(symbol):
            continue
        try:
            cur = _inputs(symbol, expiry, None, width)
            fetched = cur["fetched"]
            fresh = fetched >= boundary + dt.timedelta(seconds=PUBLISH_LAG)
            late = fresh and (_latest_minute(cur) or closed) < closed and (now - fetched).total_seconds() >= 20 \
                and fetched < boundary + dt.timedelta(seconds=PUBLISH_LAG + 20)
            if fresh and not late:
                continue
            _inputs.refresh_now(symbol, expiry, None, width, _extra=dict(candle_ttl=0))
            trending.cache_clear()
            done.append(k)
        except Exception as e:
            log.debug("live refresh %s: %s", k, e)
    return done


def refresh(symbol: str, expiry: str | None, day: str | None, width: int = 7):
    """The page's Refresh button: refetch the chain and the newest minute candles now (bypassing every cache)."""
    width = max(2, min(int(width), 15))
    _inputs.refresh_now(symbol, expiry, day, width, _extra=dict(candle_ttl=0))
    trending.cache_clear()


def _live_loop():
    while True:
        now = dt.datetime.now()
        if _viewed:
            refresh_live(now)
        time.sleep(max(1.0, 5 - (time.time() % 5)))


def _ensure_live():
    global _live_thread
    import threading
    if _live_thread is None or not _live_thread.is_alive():
        _live_thread = threading.Thread(target=_live_loop, name="trending-live", daemon=True)
        _live_thread.start()


# ---------------- live breakout alerts ----------------
WATCH_EVERY = 150                                    # seconds between checks while a market is open
_alerted: set = set()
_watch_thread = None


def _watch_list() -> list[str]:
    from scanner import universe
    out = list(universe.SHOWN_INDICES) if market.market_open("NSE") else []
    if market.market_open("MCX"):
        out += ["CRUDEOIL", "NATURALGAS"]
    return out


def check_breakouts(now: dt.datetime | None = None, notify=None) -> list[str]:
    """One pass: raise an alert for each fresh breakout (its interval ended in the last 12 minutes) not seen before."""
    from api import live
    notify = notify or live.add_event
    now = now or dt.datetime.now()
    sent = []
    for sym in _watch_list():
        try:
            d = trending(sym, None, None, 5, 7)
        except Exception as e:                                       # one symbol failing must not stop the rest
            log.debug("breakout check %s: %s", sym, e)
            continue
        for r in d["rows"]:                                          # the time window below picks the fresh ones
            b = r.get("breakout")
            end = dt.datetime.combine(dt.date.fromisoformat(d["day"]), dt.time(*map(int, r["end"].split(":"))))
            k = (sym, d["day"], r["time"], b and b["dir"])
            if not b or k in _alerted or not (0 <= (now - end).total_seconds() <= 720):
                continue
            _alerted.add(k)
            up = b["dir"] == "up"
            text = (f"⚡ Breakout {'UP' if up else 'DOWN'} {d['root']} at {r['time']}: out of a {b['range_pts']:,.0f}-pt range "
                    f"({b['range_lo']:,.0f}–{b['range_hi']:,.0f}), {'put' if up else 'call'} writers adding"
                    + (f", {'call' if up else 'put'} writers covering" if b["both"] else "")
                    + f" ({b['flow']:+.0f}% flow){', OI ahead of price' if b['ahead'] else ''}. Price {r['ltp']:,.2f}. See Scanner → Trending OI.")
            notify(text, "profit" if up else "loss", f"scanner:trendoi:{d['segment']}:{sym}")
            sent.append(text)
    return sent


def _warm():
    """At start-up: load the default view (Nifty, nearest expiry, ±7 strikes) so the first open of the page is quick.
    Only Nifty: the other indices and Crude / Natgas are kept warm by the breakout watcher during their market hours,
    and warming all five at start-up cost ~300 API calls just when the day's scans need the budget most."""
    for sym in ["NIFTY 50"]:
        try:
            _inputs(sym, None, None, 7)
        except Exception as e:
            log.debug("warm %s: %s", sym, e)


def _watch_loop():
    import time
    data._mark(True)                                 # alerts + start-up warm-up are background work
    _warm()
    while True:
        try:
            if _watch_list() and data.LIMIT.budget_ok(0.6):
                check_breakouts()
        except Exception as e:
            log.warning("breakout watcher: %s", e)
        time.sleep(WATCH_EVERY)


def start_watch():
    """Background breakout alerts for the shown indices (and Crude/Natgas in MCX hours). Started with the app."""
    global _watch_thread
    import threading
    if _watch_thread is None or not _watch_thread.is_alive():
        _watch_thread = threading.Thread(target=_watch_loop, name="breakout-watch", daemon=True)
        _watch_thread.start()
