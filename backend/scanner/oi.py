"""Open-interest analysis: futures build-up (any timeframe) and option-chain analytics with greeks."""
from __future__ import annotations

import datetime as dt

import numpy as np
import pandas as pd
import upstox_client

import market
from scanner import data

BUILDUP_DIR = {"Long build-up": 1, "Short covering": 1, "Short build-up": -1, "Long unwinding": -1}


def buildup(price_chg: float | None, oi_chg: float | None, oi_min: float = 0.0) -> str:
    """Price up + OI up = long build-up; price down + OI up = short build-up; price up + OI down = short covering;
    price down + OI down = long unwinding."""
    if price_chg is None or oi_chg is None or pd.isna(price_chg) or pd.isna(oi_chg) or abs(oi_chg) < oi_min:
        return "—"
    if oi_chg > 0:
        return "Long build-up" if price_chg >= 0 else "Short build-up"
    return "Short covering" if price_chg >= 0 else "Long unwinding"


def futures_buildup_tf(fut: pd.DataFrame, bars: int = 1) -> dict:
    """Build-up over the last `bars` candles of a futures series that carries OI."""
    if fut is None or len(fut) <= bars or "oi" not in fut or not fut.oi.iloc[-1]:
        return dict(label="—", price_chg=None, oi_chg=None)
    a, b = fut.iloc[-1 - bars], fut.iloc[-1]
    pc = (b.close / a.close - 1) * 100
    oc = (b.oi / a.oi - 1) * 100 if a.oi else None
    return dict(label=buildup(pc, oc), price_chg=pc, oi_chg=oc)


# ---------------- option chain ----------------
def chain(underlying_key: str, expiry: dt.date) -> tuple[float, pd.DataFrame]:
    """Full chain with greeks: one row per strike, CE_* and PE_* columns."""
    if underlying_key.startswith("MCX"):
        spot, rows = market._mcx_chain("MCX|" + _mcx_root(underlying_key), expiry)
        recs = []
        for r in rows:
            rec = {"strike": r["strike"]}
            for side in ("CE", "PE"):
                o = r[side] or {}
                rec.update({f"{side}_{k}": o.get(k) for k in ("key", "ltp", "bid", "ask", "oi", "prev_oi", "volume",
                                                               "close", "iv", "delta", "theta")})
                rec.update({f"{side}_gamma": None, f"{side}_vega": None, f"{side}_pop": None})
            recs.append(rec)
        return spot, pd.DataFrame(recs)
    resp = data._call(upstox_client.OptionsApi(data.client()).get_put_call_option_chain, underlying_key,
                      expiry.isoformat()).data or []
    spot, recs = 0.0, []
    for r in resp:
        r = r.to_dict()
        spot = r.get("underlying_spot_price") or spot
        rec = {"strike": r["strike_price"]}
        for side, k in (("CE", "call_options"), ("PE", "put_options")):
            o = r.get(k) or {}
            md, g = o.get("market_data") or {}, o.get("option_greeks") or {}
            rec.update({f"{side}_key": o.get("instrument_key"), f"{side}_ltp": md.get("ltp"),
                        f"{side}_bid": md.get("bid_price"), f"{side}_ask": md.get("ask_price"),
                        f"{side}_oi": md.get("oi"), f"{side}_prev_oi": md.get("prev_oi"),
                        f"{side}_volume": md.get("volume"), f"{side}_close": md.get("close_price"),
                        f"{side}_iv": g.get("iv"), f"{side}_delta": g.get("delta"), f"{side}_theta": g.get("theta"),
                        f"{side}_gamma": g.get("gamma"), f"{side}_vega": g.get("vega"), f"{side}_pop": g.get("pop")})
        recs.append(rec)
    df = pd.DataFrame(recs).sort_values("strike").reset_index(drop=True) if recs else pd.DataFrame()
    return float(spot), df


def _mcx_root(fut_key: str) -> str:
    from scanner.universe import master
    x = next((x for x in master() if x["instrument_key"] == fut_key), None)
    return x["underlying_symbol"] if x else "CRUDEOIL"


def analytics(spot: float, ch: pd.DataFrame) -> dict:
    """PCR, max pain, OI walls, OI-change bias, ATM IV, straddle-implied move, strike-level build-up.

    OI walls (support/resistance) are taken only from strikes the market can realistically reach by expiry: within
    twice the straddle-implied move (kept between 1% and 5% of spot). Far out-of-the-money strikes collect large OI
    simply because they are cheap, so the biggest OI in the whole chain is reported separately (call_far / put_far)."""
    if ch.empty:
        return {}
    ch = ch.copy()
    for s in ("CE", "PE"):
        for col in ("oi", "prev_oi", "ltp", "close", "volume"):
            ch[f"{s}_{col}"] = pd.to_numeric(ch[f"{s}_{col}"], errors="coerce").fillna(0)
        ch[f"{s}_chg_oi"] = ch[f"{s}_oi"] - ch[f"{s}_prev_oi"]
        ch[f"{s}_chg_px"] = np.where(ch[f"{s}_close"] > 0, (ch[f"{s}_ltp"] / ch[f"{s}_close"] - 1) * 100, np.nan)
        ch[f"{s}_buildup"] = [buildup(p, o) if (o or 0) != 0 else "—" for p, o in zip(ch[f"{s}_chg_px"], ch[f"{s}_chg_oi"])]
    K = ch.strike.values
    pain = [float(((np.maximum(k - K, 0) * ch.CE_oi.values).sum() + (np.maximum(K - k, 0) * ch.PE_oi.values).sum()))
            for k in K]
    atm_i = int(np.abs(K - spot).argmin())
    near = ch.iloc[max(0, atm_i - 6): atm_i + 7]
    ce_oi, pe_oi = ch.CE_oi.sum(), ch.PE_oi.sum()
    ce_add, pe_add = near.CE_chg_oi.sum(), near.PE_chg_oi.sum()
    atm = ch.iloc[atm_i]
    straddle = (atm.CE_ltp or 0) + (atm.PE_ltp or 0)
    move = straddle / spot if spot and straddle else 0.02
    band = float(np.clip(2 * move, 0.01, 0.05)) * spot
    above = ch[(ch.strike >= spot) & (ch.strike <= spot + band)]
    below = ch[(ch.strike <= spot) & (ch.strike >= spot - band)]

    def walls(df, col, n=2):
        x = df[df[col] > 0].nlargest(n, col)
        return [(float(r.strike), float(r[col])) for _, r in x.iterrows()]
    far_c = ch[ch.strike > spot + band]
    far_p = ch[ch.strike < spot - band]
    call_walls, put_walls = walls(above, "CE_oi"), walls(below, "PE_oi")
    oi_bias = ("Bullish: more put writing than call writing near ATM" if pe_add > 1.2 * max(ce_add, 0) and pe_add > 0
               else "Bearish: more call writing than put writing near ATM" if ce_add > 1.2 * max(pe_add, 0) and ce_add > 0
               else "Neutral: writers balanced near ATM")
    return dict(
        chain=ch, atm_strike=float(atm.strike), pcr=pe_oi / ce_oi if ce_oi else np.nan,
        pcr_vol=ch.PE_volume.sum() / ch.CE_volume.sum() if ch.CE_volume.sum() else np.nan,
        max_pain=float(K[int(np.argmin(pain))]),
        call_wall=call_walls[0][0] if call_walls else None, put_wall=put_walls[0][0] if put_walls else None,
        call_walls=call_walls, put_walls=put_walls, band_pct=100 * band / spot if spot else np.nan,
        call_far=walls(far_c, "CE_oi", 1)[0] if walls(far_c, "CE_oi", 1) else None,
        put_far=walls(far_p, "PE_oi", 1)[0] if walls(far_p, "PE_oi", 1) else None,
        call_add_wall=float(above.loc[above.CE_chg_oi.idxmax(), "strike"]) if len(above) and above.CE_chg_oi.max() > 0 else None,
        put_add_wall=float(below.loc[below.PE_chg_oi.idxmax(), "strike"]) if len(below) and below.PE_chg_oi.max() > 0 else None,
        ce_add=float(ce_add), pe_add=float(pe_add), oi_bias=oi_bias,
        atm_iv=np.nanmean([pd.to_numeric(atm.CE_iv, errors="coerce"), pd.to_numeric(atm.PE_iv, errors="coerce")]),
        straddle=straddle, move_pct=100 * straddle / spot if spot else np.nan)


def suggest_option(ch: pd.DataFrame, direction: int, lot: int | None, target_delta: float = 0.55) -> dict | None:
    """Slightly in-the-money option for the direction (|delta| ~ 0.55): cheaper than futures, less decay than OTM."""
    side = "CE" if direction > 0 else "PE"
    d = pd.to_numeric(ch[f"{side}_delta"], errors="coerce")
    ok = ch[(d.abs() > 0.05) & (pd.to_numeric(ch[f"{side}_ltp"], errors="coerce") > 0)]
    if ok.empty:
        return None
    r = ok.loc[(pd.to_numeric(ok[f"{side}_delta"]).abs() - target_delta).abs().idxmin()]
    px = float(r[f"{side}_ask"] or r[f"{side}_ltp"])
    lot = int(lot or 1)
    return dict(side=side, strike=float(r.strike), key=r[f"{side}_key"], premium=px, delta=r[f"{side}_delta"],
                theta=r[f"{side}_theta"], iv=r[f"{side}_iv"], gamma=r.get(f"{side}_gamma"), vega=r.get(f"{side}_vega"),
                lot=lot, cost=px * lot, theta_lot=(r[f"{side}_theta"] or 0) * lot,
                breakeven=float(r.strike) + (px if side == "CE" else -px))
