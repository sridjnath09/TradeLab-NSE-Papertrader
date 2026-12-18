"""
Paper broker: virtual cash, simulated orders and positions, persisted in SQLite.

A BUY opens a position with optional stop-loss, target and trailing stop; buying the same contract (same product)
again while it is open averages into that position (weighted average price, same SL/target). Fills use the real
Upstox bid/ask: buys fill at the ask, exits at the bid.

Instruments: index / stock / commodity options and futures, and NSE/BSE stocks. Product:
  MIS  = intraday: auto square-off (NSE/BSE 15:15, MCX 15 min before close) when the setting is on
  CNC  = stock delivery: held until you sell
  NRML = options / futures carried overnight: held until exit or expiry

Direction: +1 long (bought first), -1 short (sold first; futures only). Futures block the exchange margin (from Upstox's
margin API) instead of the full value; P&L = direction x (price - entry) x qty x mult, where mult is the rupee value of
one price point per unit of quantity (1 on NSE/BSE; qty_multiplier / lot_size on MCX, e.g. 100 for gold).
"""
from __future__ import annotations

import datetime as dt
import os
import pathlib
import logging
import sqlite3
import threading
import time
from contextlib import contextmanager

import market

DB_PATH = pathlib.Path(os.environ.get("PAPER_DB") or pathlib.Path(__file__).resolve().parent / "data" / "paper_trades.db")
DEFAULT_CAPITAL = float(os.environ.get("INITIAL_CAPITAL") or 1_000_000)

SCHEMA = """
CREATE TABLE IF NOT EXISTS account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    initial_capital REAL NOT NULL,
    cash REAL NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    instrument_key TEXT NOT NULL,
    symbol TEXT NOT NULL,
    underlying TEXT, expiry TEXT, strike REAL, opt_type TEXT,
    side TEXT NOT NULL,                 -- BUY / SELL
    qty INTEGER NOT NULL,
    lot_size INTEGER NOT NULL,
    order_type TEXT NOT NULL,           -- MARKET / LIMIT
    limit_price REAL,
    sl REAL, target REAL, trail_pct REAL,
    status TEXT NOT NULL,               -- PENDING / FILLED / CANCELLED / REJECTED
    fill_price REAL, filled_at TEXT,
    position_id INTEGER,
    source TEXT DEFAULT 'manual',
    note TEXT
);
CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    instrument_key TEXT NOT NULL,
    symbol TEXT NOT NULL,
    underlying TEXT, expiry TEXT, strike REAL, opt_type TEXT,
    qty INTEGER NOT NULL,
    lot_size INTEGER NOT NULL,
    entry_price REAL NOT NULL,
    entry_at TEXT NOT NULL,
    sl REAL, target REAL, trail_pct REAL,
    trail_armed INTEGER DEFAULT 0,
    last_price REAL,
    status TEXT NOT NULL,               -- OPEN / CLOSED
    exit_price REAL, exit_at TEXT, exit_reason TEXT,
    charges REAL DEFAULT 0,
    pnl REAL,
    source TEXT DEFAULT 'manual'
);
CREATE TABLE IF NOT EXISTS proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    strategy TEXT NOT NULL,
    instrument_key TEXT NOT NULL,
    symbol TEXT NOT NULL,
    underlying TEXT, expiry TEXT, strike REAL, opt_type TEXT,
    lot_size INTEGER NOT NULL, lots INTEGER NOT NULL,
    spot REAL, ask REAL, bid REAL,
    sl_pct REAL, tgt_pct REAL, trail_pct REAL,
    signal_text TEXT, context TEXT,
    risk_ok INTEGER, risk_notes TEXT,
    ai_decision TEXT, ai_confidence INTEGER, ai_reasoning TEXT, ai_risks TEXT, ai_model TEXT, ai_cost REAL,
    status TEXT NOT NULL,          -- REVIEWING / PENDING / EXECUTED / REJECTED / EXPIRED / BLOCKED / FAILED
    decided_at TEXT, decided_by TEXT, order_id INTEGER, note TEXT,
    shadow_status TEXT,            -- what the trade would have done whether or not it was taken
    shadow_sl REAL, shadow_trail_armed INTEGER DEFAULT 0,
    shadow_exit REAL, shadow_exit_at TEXT, shadow_reason TEXT, shadow_pnl REAL
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS swing_recs (          -- swing top-5 picks and how each played out (see api/swing_track.py)
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_date TEXT NOT NULL, rank INTEGER, symbol TEXT NOT NULL, key TEXT NOT NULL, name TEXT, sector TEXT,
    score REAL, entry REAL, stop REAL, t1 REAL, t2 REAL, risk_pct REAL,
    pop REAL, pop_n INTEGER, hold_med REAL, hold_p25 REAL, hold_p75 REAL,  -- the historical record shown with the pick
    source TEXT NOT NULL,                         -- live: recorded that evening; backfill: rebuilt from the replay
    status TEXT NOT NULL, fill_date TEXT, fill REAL, exit_date TEXT, exit REAL, r REAL, held INTEGER, half INTEGER DEFAULT 0,
    created_at TEXT, updated_at TEXT,
    UNIQUE (signal_date, key)
);
CREATE TABLE IF NOT EXISTS notifications (        -- the bell: fills, stops, targets, alerts (newest kept, see NOTES_KEEP)
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL, text TEXT NOT NULL, kind TEXT DEFAULT 'info',
    link TEXT,                                    -- where a click goes: "portfolio", "scanner:trendoi:Index:NIFTY 50" ...
    read INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS strategies (          -- option strategies placed from the builder; legs are positions
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL, symbol TEXT NOT NULL, root TEXT, segment TEXT, product TEXT,
    status TEXT NOT NULL DEFAULT 'OPEN',          -- OPEN / CLOSED
    closed_at TEXT,
    entry_net REAL,                               -- premium received (+) or paid (−) at entry, in rupees
    max_profit REAL, max_loss REAL,               -- at entry, on expiry
    adjustments INTEGER DEFAULT 0,
    entry_spot REAL                               -- underlying price when the strategy was entered
);
"""


def now() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


# ---- optional cloud copy of the database (hosted runs only: set GCS_DB_BUCKET) ----
# A free host wipes its disk on restart, so the SQLite file is restored from a bucket on first use and
# uploaded after each write. Price-only updates are throttled to save upload operations.
_restored, _last_upload = False, 0.0
_sync_lock = threading.Lock()
UPLOAD_EVERY = 300.0
log = logging.getLogger("engine")


def _blob():
    from google.cloud import storage
    import cloud
    return storage.Client(credentials=cloud.credentials()).bucket(market.env_value("GCS_DB_BUCKET")).blob(market.env_value("GCS_DB_OBJECT") or "paper_trades_web.db")


def _restore():
    """Pull the cloud copy once per process. A fresh start (no object yet) is fine; any other failure raises, so a
    broken connection can never lead to an empty local DB overwriting the saved one."""
    global _restored
    if _restored or not market.env_value("GCS_DB_BUCKET"):
        _restored = True
        return
    with _sync_lock:
        if _restored:
            return
        if not DB_PATH.exists():
            from google.api_core.exceptions import NotFound
            try:
                _blob().download_to_filename(str(DB_PATH))
            except NotFound:
                pass
        _restored = True


def _upload(urgent: bool):
    global _last_upload
    if not market.env_value("GCS_DB_BUCKET") or not (urgent or time.time() - _last_upload >= UPLOAD_EVERY):
        return
    with _sync_lock:
        try:
            tmp = DB_PATH.with_suffix(".snapshot")
            src, dst = sqlite3.connect(DB_PATH), sqlite3.connect(tmp)
            src.backup(dst)
            src.close(); dst.close()
            _blob().upload_from_filename(str(tmp))
            tmp.unlink(missing_ok=True)
            _last_upload = time.time()
        except Exception as e:
            log.warning("cloud backup failed: %s", e)


@contextmanager
def db(urgent: bool = True):
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    _restore()
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    try:
        yield con
        con.commit()
        changed = con.total_changes > 0
    finally:
        con.close()
    if changed:
        _upload(urgent)


def init(capital: float = DEFAULT_CAPITAL):
    with db() as con:
        con.executescript(SCHEMA)
        if "buys" not in {r[1] for r in con.execute("PRAGMA table_info(positions)")}:
            con.execute("ALTER TABLE positions ADD COLUMN buys INTEGER DEFAULT 1")
        for table in ("positions", "orders"):
            cols = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
            for col, ddl in (("product", "TEXT DEFAULT 'MIS'"), ("direction", "INTEGER DEFAULT 1"),
                             ("mult", "REAL DEFAULT 1"), ("margin", "REAL"), ("strategy_id", "INTEGER")):
                if col not in cols:
                    con.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
        if "entry_spot" not in {r[1] for r in con.execute("PRAGMA table_info(strategies)")}:
            con.execute("ALTER TABLE strategies ADD COLUMN entry_spot REAL")
        if not con.execute("SELECT 1 FROM account").fetchone():
            con.execute("INSERT INTO account VALUES (1, ?, ?, ?)", (capital, capital, now()))
        _merge_open_duplicates(con)


def _merge_open_duplicates(con):
    """Older versions opened a new position per buy. Fold open duplicates of one contract into the oldest one."""
    dups = con.execute("""SELECT instrument_key, COALESCE(product,'MIS'), COALESCE(direction,1), COALESCE(strategy_id,0)
                          FROM positions WHERE status='OPEN' GROUP BY 1, 2, 3, 4 HAVING COUNT(*) > 1""").fetchall()
    for key, product, direction, sid in dups:
        ps = con.execute("""SELECT * FROM positions WHERE status='OPEN' AND instrument_key=? AND COALESCE(product,'MIS')=?
                            AND COALESCE(direction,1)=? AND COALESCE(strategy_id,0)=? ORDER BY id""",
                         (key, product, direction, sid)).fetchall()
        keep, rest = ps[0], ps[1:]
        qty = sum(p["qty"] for p in ps)
        avg = sum(p["qty"] * p["entry_price"] for p in ps) / qty
        con.execute("""UPDATE positions SET qty=?, entry_price=?, charges=?, buys=?, trail_armed=?, margin=? WHERE id=?""",
                    (qty, avg, sum(p["charges"] or 0 for p in ps), sum(p["buys"] or 1 for p in ps),
                     max(p["trail_armed"] or 0 for p in ps), sum(_margin(dict(p)) for p in ps), keep["id"]))
        for p in rest:
            con.execute("UPDATE orders SET position_id=? WHERE position_id=?", (keep["id"], p["id"]))
            con.execute("DELETE FROM positions WHERE id=?", (p["id"],))


def reset(capital: float):
    with db() as con:
        con.executescript("DROP TABLE IF EXISTS orders; DROP TABLE IF EXISTS positions; DROP TABLE IF EXISTS account; "
                          "DROP TABLE IF EXISTS strategies;")
    init(capital)


# ---------- charges (Upstox, approx.) ----------
# Brokerage ₹20/order (stocks: min(₹20, 2.5% delivery / 0.1% intraday)); SEBI ₹10/crore; GST 18% on brokerage +
# exchange + SEBI.  Taxes / exchange fees per segment:
#   Options  NSE/BSE: STT 0.1% on sell, exchange 0.03503%, stamp 0.003% on buy. MCX: CTT 0.05% sell, exchange 0.0418%.
#   Futures  NSE/BSE: STT 0.02% on sell, exchange 0.00173%, stamp 0.002% on buy. MCX: CTT 0.01% sell, exchange 0.0021%.
#   Stocks   delivery: STT 0.1% both sides, stamp 0.015% buy, DP ₹20 + GST on sell; intraday: STT 0.025% sell,
#            stamp 0.003% buy; exchange 0.00297%.
def is_equity(key: str) -> bool:
    return str(key).startswith(("NSE_EQ", "BSE_EQ"))


def kind_of(key: str, opt_type: str | None) -> str:
    return "EQ" if is_equity(key) else "FUT" if opt_type == "FUT" else "OPT"


def _equity_charges(value: float, buy: bool, product: str) -> float:
    delivery = product == "CNC"
    brokerage = min(20.0, value * (0.025 if delivery else 0.001))
    exch, sebi = 0.0000297 * value, 1e-6 * value
    stt = 0.001 * value if delivery else (0.0 if buy else 0.00025 * value)
    stamp = (0.00015 if delivery else 0.00003) * value if buy else 0.0
    dp = 20.0 * 1.18 if (delivery and not buy) else 0.0
    return brokerage + exch + sebi + stt + stamp + dp + 0.18 * (brokerage + exch + sebi)


def charges(value: float, key: str, product: str, kind: str, side: str) -> float:
    """Charges for one leg. side = 'BUY' or 'SELL' (a short's entry is a SELL, its exit a BUY)."""
    if kind == "EQ":
        return _equity_charges(value, side == "BUY", product)
    mcx = str(key).startswith("MCX")
    brokerage, sebi = 20.0, 1e-6 * value
    if kind == "FUT":
        exch = (0.000021 if mcx else 0.0000173) * value
        tax = (0.0001 if mcx else 0.0002) * value if side == "SELL" else 0.0
        stamp = 0.00002 * value if side == "BUY" else 0.0
    else:
        exch = (0.000418 if mcx else 0.0003503) * value
        tax = (0.0005 if mcx else 0.001) * value if side == "SELL" else 0.0
        stamp = 0.00003 * value if side == "BUY" else 0.0
    return brokerage + exch + sebi + tax + stamp + 0.18 * (brokerage + exch + sebi)


def buy_charges(value: float, key: str = "", product: str = "MIS", kind: str | None = None) -> float:
    return charges(value, key, product, kind or ("EQ" if is_equity(key) else "OPT"), "BUY")


def sell_charges(value: float, key: str = "", product: str = "MIS", kind: str | None = None) -> float:
    return charges(value, key, product, kind or ("EQ" if is_equity(key) else "OPT"), "SELL")


def _dir(p: dict) -> int:
    return int(p.get("direction") or 1)


def _mult(p: dict) -> float:
    return float(p.get("mult") or 1.0)


def _margin(p: dict) -> float:
    """Cash blocked by an open position: the exchange margin for futures, the full cost for everything else."""
    m = p.get("margin")
    return float(m) if m is not None else p["qty"] * p["entry_price"] * _mult(p)


def unrealised(p: dict, price: float | None = None) -> float:
    px = price if price is not None else (p.get("last_price") or p["entry_price"])
    return _dir(p) * (px - p["entry_price"]) * p["qty"] * _mult(p)


# ---------- queries ----------
def account() -> dict:
    with db() as con:
        a = dict(con.execute("SELECT * FROM account").fetchone())
        open_pos = [dict(r) for r in con.execute("SELECT * FROM positions WHERE status='OPEN'")]
        realised = con.execute("SELECT COALESCE(SUM(pnl),0) FROM positions WHERE status='CLOSED'").fetchone()[0]
        pend = [dict(r) for r in con.execute("SELECT * FROM orders WHERE status='PENDING'")]
    blocked = sum(o["margin"] if o.get("margin") is not None else o["qty"] * (o["limit_price"] or 0) * _mult(o)
                  for o in pend)
    invested = sum(_margin(p) for p in open_pos)
    unreal = sum(unrealised(p) for p in open_pos)
    a.update(invested=invested, unrealised=unreal, realised=realised, blocked=blocked, available=a["cash"] - blocked,
             equity=a["cash"] + invested + unreal)
    return a


def open_positions() -> list[dict]:
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM positions WHERE status='OPEN' ORDER BY id DESC")]


def closed_positions() -> list[dict]:
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM positions WHERE status='CLOSED' ORDER BY id")]


def orders(status: str | None = None) -> list[dict]:
    with db() as con:
        q = "SELECT * FROM orders" + (" WHERE status=?" if status else "") + " ORDER BY id DESC"
        return [dict(r) for r in con.execute(q, (status,) if status else ())]


def has_strategy_trade_today(tag: str) -> bool:
    with db() as con:
        return con.execute("SELECT 1 FROM orders WHERE source=? AND substr(created_at,1,10)=? AND status!='REJECTED'",
                           (tag, dt.date.today().isoformat())).fetchone() is not None


# ---------- order placement ----------
def place_order(inst: dict, lots: int, order_type: str, quote: dict, side: str = "BUY",
                limit_price: float | None = None, sl: float | None = None, target: float | None = None,
                trail_pct: float | None = None, source: str = "manual", note: str = "", product: str = "MIS",
                margin_per_lot: float | None = None, strategy_id: int | None = None) -> dict:
    """Open (or add to) a position.
    inst: instrument_key, symbol, underlying, expiry, strike, opt_type ('CE'/'PE'/'FUT'/'EQ'), lot_size, mult (opt.).
    side: 'BUY' = long, 'SELL' = short (futures, and options written from the strategy builder). Market BUY fills at
    the ask, market SELL at the bid. Futures and short options need margin_per_lot (from Upstox's margin API);
    everything else blocks its full cost."""
    kind = kind_of(inst["instrument_key"], inst.get("opt_type"))
    direction = 1 if side == "BUY" else -1
    lot_size, mult = int(inst["lot_size"]), float(inst.get("mult") or 1.0)
    qty = lots * lot_size
    margin = float(margin_per_lot) * lots if ((kind == "FUT" or direction < 0) and margin_per_lot is not None) else None
    row = dict(created_at=now(), instrument_key=inst["instrument_key"], symbol=inst["symbol"],
               underlying=inst.get("underlying"), expiry=str(inst.get("expiry")), strike=inst.get("strike"),
               opt_type=inst.get("opt_type"), side=side, qty=qty, lot_size=lot_size,
               order_type=order_type, limit_price=limit_price, sl=sl, target=target, trail_pct=trail_pct,
               status="PENDING", source=source, note=note, product=product, direction=direction, mult=mult,
               margin=margin, strategy_id=strategy_id)
    if direction < 0 and kind == "EQ":
        return _reject(row, "Short selling is available for futures and options only")
    if (kind == "FUT" or direction < 0) and margin is None:
        return _reject(row, "Margin unavailable — try again in a moment")
    acct = account()
    touch = (quote.get("ask") if side == "BUY" else quote.get("bid")) or quote.get("ltp")

    def need(px):
        value = qty * px * mult
        return (margin if margin is not None else value) + charges(value, inst["instrument_key"], product, kind, side)

    if order_type == "MARKET":
        if not touch:
            return _reject(row, "No bid/ask/LTP available")
        price = float(touch)
    else:
        if not limit_price or limit_price <= 0:
            return _reject(row, "Limit price required")
        price = float(limit_price)
        marketable = touch and (touch <= limit_price if side == "BUY" else touch >= limit_price)
        if marketable:                            # fills now at the touch
            price = float(touch)
        else:
            if need(limit_price) > acct["available"]:
                return _reject(row, f"Insufficient funds: need ₹{need(limit_price):,.0f}, "
                                    f"available ₹{acct['available']:,.0f}")
            return _insert_order(row)
    if need(price) > acct["available"]:
        return _reject(row, f"Insufficient funds: need ₹{need(price):,.0f}, available ₹{acct['available']:,.0f}")
    order = _insert_order(row)
    _fill(order["id"], price)
    return get_order(order["id"])


def place_buy(inst: dict, lots: int, order_type: str, quote: dict, limit_price: float | None = None,
              sl: float | None = None, target: float | None = None, trail_pct: float | None = None,
              source: str = "manual", note: str = "", product: str = "MIS") -> dict:
    """Long entry (stocks / options) — kept for the strategy assistant and older callers."""
    return place_order(inst, lots, order_type, quote, "BUY", limit_price, sl, target, trail_pct, source, note, product)


def _reject(row: dict, why: str) -> dict:
    row.update(status="REJECTED", note=why)
    return _insert_order(row)


def _insert_order(row: dict) -> dict:
    with db() as con:
        cols = ",".join(row)
        cur = con.execute(f"INSERT INTO orders ({cols}) VALUES ({','.join('?' * len(row))})", tuple(row.values()))
        row["id"] = cur.lastrowid
    return row


def get_order(oid: int) -> dict:
    with db() as con:
        return dict(con.execute("SELECT * FROM orders WHERE id=?", (oid,)).fetchone())


def _fill(oid: int, price: float):
    o = get_order(oid)
    product, direction, mult = o.get("product") or "MIS", _dir(o), _mult(o)
    kind = kind_of(o["instrument_key"], o["opt_type"])
    value = o["qty"] * price * mult
    block = o["margin"] if o.get("margin") is not None else value
    ch = charges(value, o["instrument_key"], product, kind, "BUY" if direction > 0 else "SELL")
    with db() as con:
        con.execute("BEGIN IMMEDIATE")            # app and assistant share this DB
        p = con.execute("""SELECT * FROM positions WHERE status='OPEN' AND instrument_key=? AND COALESCE(product,'MIS')=?
                           AND COALESCE(direction,1)=? AND COALESCE(strategy_id,0)=COALESCE(?,0)""",
                        (o["instrument_key"], product, direction, o.get("strategy_id"))).fetchone()
        if p:                                     # averaging: one position, weighted average price
            p = dict(p)
            qty = p["qty"] + o["qty"]
            avg = (p["qty"] * p["entry_price"] + o["qty"] * price) / qty
            con.execute("""UPDATE positions SET qty=?, entry_price=?, charges=charges+?, buys=COALESCE(buys,1)+1,
                           last_price=?, margin=? WHERE id=?""", (qty, avg, ch, price, _margin(p) + block, p["id"]))
            con.execute("UPDATE orders SET status='FILLED', fill_price=?, filled_at=?, position_id=? WHERE id=?",
                        (price, now(), p["id"], oid))
            con.execute("UPDATE account SET cash = cash - ? WHERE id=1", (block + ch,))
            return
        cur = con.execute(
            """INSERT INTO positions (instrument_key, symbol, underlying, expiry, strike, opt_type, qty, lot_size,
               entry_price, entry_at, sl, target, trail_pct, last_price, status, charges, source, product, direction,
               mult, margin, strategy_id)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'OPEN', ?, ?, ?, ?, ?, ?, ?)""",
            (o["instrument_key"], o["symbol"], o["underlying"], o["expiry"], o["strike"], o["opt_type"], o["qty"],
             o["lot_size"], price, now(), o["sl"], o["target"], o["trail_pct"], price, ch, o["source"], product,
             direction, mult, block, o.get("strategy_id")))
        con.execute("UPDATE orders SET status='FILLED', fill_price=?, filled_at=?, position_id=? WHERE id=?",
                    (price, now(), cur.lastrowid, oid))
        con.execute("UPDATE account SET cash = cash - ? WHERE id=1", (block + ch,))


_fill_buy = _fill                                  # old name


def cancel_order(oid: int):
    with db() as con:
        con.execute("UPDATE orders SET status='CANCELLED', note='Cancelled by user' WHERE id=? AND status='PENDING'", (oid,))


def exit_position(pid: int, price: float, reason: str) -> bool:
    with db() as con:
        con.execute("BEGIN IMMEDIATE")            # app and assistant share this DB: exit exactly once
        p = con.execute("SELECT * FROM positions WHERE id=? AND status='OPEN'", (pid,)).fetchone()
        if not p:
            con.rollback()
            return False
        p = dict(p)
        d, mult = _dir(p), _mult(p)
        kind = kind_of(p["instrument_key"], p["opt_type"])
        exit_side = "SELL" if d > 0 else "BUY"
        ch = charges(p["qty"] * price * mult, p["instrument_key"], p["product"] or "MIS", kind, exit_side)
        gross = unrealised(p, price)
        pnl = gross - (p["charges"] or 0) - ch
        con.execute("""UPDATE positions SET status='CLOSED', exit_price=?, exit_at=?, exit_reason=?,
                       charges=charges+?, pnl=?, last_price=? WHERE id=?""",
                    (price, now(), reason, ch, pnl, price, pid))
        con.execute("UPDATE account SET cash = cash + ? WHERE id=1", (_margin(p) + gross - ch,))
        con.execute("""INSERT INTO orders (created_at, instrument_key, symbol, underlying, expiry, strike, opt_type,
                       side, qty, lot_size, order_type, status, fill_price, filled_at, position_id, source, note, product,
                       direction, mult, strategy_id)
                       VALUES (?,?,?,?,?,?,?, ?, ?, ?, 'MARKET', 'FILLED', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (now(), p["instrument_key"], p["symbol"], p["underlying"], p["expiry"], p["strike"], p["opt_type"],
                     exit_side, p["qty"], p["lot_size"], price, now(), pid, p["source"], reason, p["product"] or "MIS",
                     -d, mult, p.get("strategy_id")))
        sid = p.get("strategy_id")
        if sid and not con.execute("SELECT 1 FROM positions WHERE strategy_id=? AND status='OPEN'", (sid,)).fetchone():
            con.execute("UPDATE strategies SET status='CLOSED', closed_at=? WHERE id=? AND status='OPEN'", (now(), sid))
    return True


def partial_exit(pid: int, qty: int, price: float, reason: str) -> dict | None:
    """Close `qty` of an open position at `price`; the rest stays open. The closed part becomes its own CLOSED row
    (so P&L history shows it), carrying its share of the entry charges and of the blocked margin plus the exit charges.
    qty >= the position's quantity closes it all. None if the position is no longer open."""
    with db() as con:
        con.execute("BEGIN IMMEDIATE")            # app and assistant share this DB
        p = con.execute("SELECT * FROM positions WHERE id=? AND status='OPEN'", (pid,)).fetchone()
        if not p:
            con.rollback()
            return None
        p = dict(p)
    if qty >= p["qty"]:
        return dict(closed_all=exit_position(pid, price, reason), qty=p["qty"])
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        p = con.execute("SELECT * FROM positions WHERE id=? AND status='OPEN'", (pid,)).fetchone()
        if not p or qty >= dict(p)["qty"]:
            con.rollback()
            return None
        p = dict(p)
        d, mult, frac = _dir(p), _mult(p), qty / p["qty"]
        kind = kind_of(p["instrument_key"], p["opt_type"])
        exit_side = "SELL" if d > 0 else "BUY"
        ch = charges(qty * price * mult, p["instrument_key"], p["product"] or "MIS", kind, exit_side)
        part = dict(p, qty=qty)
        gross = unrealised(part, price)
        entry_ch = (p["charges"] or 0) * frac
        margin_part = _margin(p) * frac
        pnl = gross - entry_ch - ch
        row = {k: v for k, v in p.items() if k != "id"}
        row.update(qty=qty, status="CLOSED", exit_price=price, exit_at=now(), exit_reason=reason, charges=entry_ch + ch,
                   pnl=pnl, last_price=price, margin=margin_part)
        cur = con.execute(f"INSERT INTO positions ({','.join(row)}) VALUES ({','.join('?' * len(row))})", tuple(row.values()))
        closed_id = cur.lastrowid
        con.execute("UPDATE positions SET qty=?, charges=?, margin=?, last_price=? WHERE id=?",
                    (p["qty"] - qty, (p["charges"] or 0) - entry_ch, _margin(p) - margin_part, price, pid))
        con.execute("UPDATE account SET cash = cash + ? WHERE id=1", (margin_part + gross - ch,))
        con.execute("""INSERT INTO orders (created_at, instrument_key, symbol, underlying, expiry, strike, opt_type,
                       side, qty, lot_size, order_type, status, fill_price, filled_at, position_id, source, note, product,
                       direction, mult, strategy_id)
                       VALUES (?,?,?,?,?,?,?, ?, ?, ?, 'MARKET', 'FILLED', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (now(), p["instrument_key"], p["symbol"], p["underlying"], p["expiry"], p["strike"], p["opt_type"],
                     exit_side, qty, p["lot_size"], price, now(), closed_id, p["source"], reason, p["product"] or "MIS",
                     -d, mult, p.get("strategy_id")))
    return dict(closed_all=False, qty=qty, pnl=pnl, remaining=p["qty"] - qty)


def modify_position(pid: int, sl: float | None, target: float | None, trail_pct: float | None):
    with db() as con:
        con.execute("UPDATE positions SET sl=?, target=?, trail_pct=? WHERE id=? AND status='OPEN'",
                    (sl, target, trail_pct, pid))


# ---------- strategies (groups of option legs) ----------
def add_strategy(row: dict) -> int:
    with db() as con:
        cur = con.execute(f"INSERT INTO strategies ({','.join(row)}) VALUES ({','.join('?' * len(row))})", tuple(row.values()))
        return cur.lastrowid


def strategies(status: str | None = "OPEN") -> list[dict]:
    with db() as con:
        q = "SELECT * FROM strategies" + (" WHERE status=?" if status else "") + " ORDER BY id DESC"
        return [dict(r) for r in con.execute(q, (status,) if status else ())]


def strategy_positions(sid: int, status: str = "OPEN") -> list[dict]:
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM positions WHERE strategy_id=? AND status=? ORDER BY id",
                                             (sid, status))]


def update_strategy(sid: int, **fields):
    with db() as con:
        con.execute(f"UPDATE strategies SET {', '.join(f'{k}=?' for k in fields)} WHERE id=?", (*fields.values(), sid))


# ---------- key/value + proposals (used by the AI assistant) ----------
def kv_get(k: str, default: str | None = None) -> str | None:
    with db() as con:
        r = con.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return r[0] if r else default


def kv_set(k: str, v: str, urgent: bool = True):
    with db(urgent) as con:
        con.execute("INSERT INTO kv VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))


# ---------- notifications (the bell) ----------
NOTES_KEEP = 500


def add_notification(text: str, kind: str = "info", link: str | None = None) -> int:
    with db(urgent=False) as con:
        nid = con.execute("INSERT INTO notifications (at, text, kind, link) VALUES (?, ?, ?, ?)", (now(), text, kind, link)).lastrowid
        con.execute("DELETE FROM notifications WHERE id <= ?", (nid - NOTES_KEEP,))
    return nid


def notifications(limit: int = 30, before: int | None = None, unread_only: bool = False) -> dict:
    """Newest first. `unseen` (the badge) counts items newer than the last time the bell was opened; `unread` the ones
    not clicked yet (Facebook style: opening clears the badge, items stay highlighted until clicked or marked read)."""
    where, args = ["1=1"], []
    if before:
        where.append("id < ?"); args.append(before)
    if unread_only:
        where.append("read = 0")
    with db() as con:
        rows = [dict(r) for r in con.execute(f"SELECT * FROM notifications WHERE {' AND '.join(where)} ORDER BY id DESC LIMIT ?",
                                             (*args, limit + 1))]
        seen = int((con.execute("SELECT v FROM kv WHERE k='notes_seen'").fetchone() or [0])[0])
        unread = con.execute("SELECT COUNT(*) FROM notifications WHERE read = 0").fetchone()[0]
        unseen = con.execute("SELECT COUNT(*) FROM notifications WHERE id > ?", (seen,)).fetchone()[0]
    for r in rows:
        r["read"] = bool(r["read"])
    return dict(items=rows[:limit], has_more=len(rows) > limit, unread=unread, unseen=unseen)


def mark_seen():
    with db(urgent=False) as con:
        top = con.execute("SELECT COALESCE(MAX(id), 0) FROM notifications").fetchone()[0]
        con.execute("INSERT INTO kv VALUES ('notes_seen', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (str(top),))


def mark_read(nid: int | None = None):
    """One notification, or all of them when nid is None."""
    with db(urgent=False) as con:
        if nid is None:
            con.execute("UPDATE notifications SET read = 1 WHERE read = 0")
        else:
            con.execute("UPDATE notifications SET read = 1 WHERE id = ?", (nid,))


def daemon_alive(max_age: float = 10.0) -> bool:
    hb = kv_get("daemon_heartbeat")
    return bool(hb) and (dt.datetime.now() - dt.datetime.fromisoformat(hb)).total_seconds() <= max_age


def add_proposal(row: dict) -> int:
    with db() as con:
        cur = con.execute(f"INSERT INTO proposals ({','.join(row)}) VALUES ({','.join('?' * len(row))})",
                          tuple(row.values()))
        return cur.lastrowid


def update_proposal(pid: int, **fields):
    with db() as con:
        con.execute(f"UPDATE proposals SET {', '.join(f'{k}=?' for k in fields)} WHERE id=?",
                    (*fields.values(), pid))


def proposals(where: str = "1=1", args: tuple = ()) -> list[dict]:
    with db() as con:
        return [dict(r) for r in con.execute(f"SELECT * FROM proposals WHERE {where} ORDER BY id DESC", args)]


def claim_proposal(pid: int, by: str) -> dict | None:
    """Atomically move a PENDING proposal to EXECUTING so only one caller can act on it."""
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        r = con.execute("SELECT * FROM proposals WHERE id=? AND status='PENDING'", (pid,)).fetchone()
        if not r:
            con.rollback()
            return None
        con.execute("UPDATE proposals SET status='EXECUTING', decided_at=?, decided_by=? WHERE id=?", (now(), by, pid))
    return dict(r)


# ---------- the matching loop ----------
def watched_keys() -> list[str]:
    with db() as con:
        a = [r[0] for r in con.execute("SELECT instrument_key FROM positions WHERE status='OPEN'")]
        b = [r[0] for r in con.execute("SELECT instrument_key FROM orders WHERE status='PENDING'")]
    return list(dict.fromkeys(a + b))


def _square_off_due(instrument_key: str, t_now: dt.datetime) -> bool:
    """NSE/BSE at 15:15; MCX 15 minutes before its session close (23:30 or 23:55)."""
    if t_now.weekday() >= 5:
        return False
    if instrument_key.startswith("MCX"):
        close = dt.datetime.combine(t_now.date(), market.mcx_close(t_now.date()))
        return close - dt.timedelta(minutes=15) <= t_now <= close
    return dt.time(15, 15) <= t_now.time() <= dt.time(15, 30)


def tick(quotes: dict[str, dict], square_off: bool = True) -> list[str]:
    """Process one round of live quotes: fill limits, trail stops, hit SL/target, square off. Returns events."""
    events = []
    t_now = dt.datetime.now()

    for o in orders("PENDING"):
        q = quotes.get(o["instrument_key"]) or {}
        buy = o["side"] == "BUY"
        touch = (q.get("ask") if buy else q.get("bid")) or q.get("ltp")
        if touch and (touch <= o["limit_price"] if buy else touch >= o["limit_price"]):
            value = o["qty"] * touch * _mult(o)
            kind = kind_of(o["instrument_key"], o["opt_type"])
            need = (o["margin"] if o.get("margin") is not None else value) + \
                charges(value, o["instrument_key"], o.get("product") or "MIS", kind, o["side"])
            if need > account()["cash"]:
                with db() as con:
                    con.execute("UPDATE orders SET status='REJECTED', note='Insufficient funds at fill' WHERE id=?", (o["id"],))
                events.append(f"Order #{o['id']} {o['symbol']} rejected: insufficient funds")
                continue
            _fill(o["id"], float(touch))
            events.append(f"Limit {o['side']} filled: {o['symbol']} x{o['qty']} @ {touch:.2f}")

    for p in open_positions():
        q = quotes.get(p["instrument_key"]) or {}
        d = _dir(p)
        ltp = q.get("ltp")
        if not ltp:
            continue
        out_px = (q.get("bid") if d > 0 else q.get("ask")) or ltp      # long exits at the bid, short at the ask
        with db(urgent=False) as con:
            con.execute("UPDATE positions SET last_price=? WHERE id=?", (ltp, p["id"]))

        sl, entry = p["sl"], p["entry_price"]
        if p["trail_pct"] and not p["trail_armed"] and d * (ltp - entry) >= entry * p["trail_pct"]:
            sl = entry if sl is None else (max(sl, entry) if d > 0 else min(sl, entry))
            with db() as con:
                con.execute("UPDATE positions SET sl=?, trail_armed=1 WHERE id=?", (sl, p["id"]))
            events.append(f"Trail armed: {p['symbol']} SL moved to cost {sl:.2f}")

        expiry = dt.date.fromisoformat(p["expiry"][:10]) if p["expiry"] and p["expiry"] != "None" else None
        if sl and (ltp <= sl if d > 0 else ltp >= sl):
            why = "SL" if d * (sl - entry) < 0 else "BREAKEVEN"
            exit_position(p["id"], float(out_px), why)
            events.append(f"{'SL hit' if why == 'SL' else 'Breakeven stop'}: {p['symbol']} exited @ {out_px:.2f}")
        elif p["target"] and (ltp >= p["target"] if d > 0 else ltp <= p["target"]):
            exit_position(p["id"], float(out_px), "TARGET")
            events.append(f"Target hit: {p['symbol']} exited @ {out_px:.2f}")
        elif square_off and (p.get("product") or "MIS") == "MIS" and _square_off_due(p["instrument_key"], t_now):
            exit_position(p["id"], float(out_px), "SQUARE-OFF")
            events.append(f"Auto square-off: {p['symbol']} @ {out_px:.2f}")
        elif expiry and expiry < dt.date.today():
            exit_position(p["id"], float(ltp), "EXPIRED")
            events.append(f"Expired: {p['symbol']} settled @ {ltp:.2f}")
    return events
