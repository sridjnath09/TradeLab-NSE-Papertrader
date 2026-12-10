"""Expiry payoff maths shared by trade ideas, strategy placement and adjustments. Legs: side BUY/SELL, opt CE/PE,
strike, lots (multiplied by `units`), price (entry). All legs are valued at intrinsic on expiry, so a calendar's
far leg is treated as expiring too (adjustment checks skip calendars)."""
from __future__ import annotations

import math

import numpy as np


def ncdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def payoff(legs: list[dict], S: np.ndarray, units: float) -> np.ndarray:
    t = np.zeros_like(S, dtype=float)
    for g in legs:
        d = 1 if g["side"] == "BUY" else -1
        intrinsic = np.maximum(S - g["strike"], 0) if g["opt"] == "CE" else np.maximum(g["strike"] - S, 0)
        t += d * (intrinsic - g["price"]) * g["lots"] * units
    return t


def stats(legs: list[dict], spot: float, units: float, iv: float, T: float, offset: float = 0.0) -> dict:
    """offset: rupees already booked (closed legs), added to every outcome."""
    ks = sorted({g["strike"] for g in legs})
    S = np.array([spot * 0.01] + ks + [spot * 3])
    y = payoff(legs, S, units) + offset
    slope_hi = (y[-1] - y[-2]) / (S[-1] - S[-2]) / units
    unl_p, unl_l = slope_hi > 0.02, slope_hi < -0.02
    be = []
    for i in range(1, len(S)):
        a, b = y[i - 1], y[i]
        if (a < 0 <= b) or (a > 0 >= b):
            be.append(float(S[i - 1] + (S[i] - S[i - 1]) * a / (a - b)))
    pop = None
    if iv > 0 and T > 0:
        s = iv * math.sqrt(T)
        mu = math.log(spot) - s * s / 2
        P = lambda x: ncdf((math.log(max(x, 1e-9)) - mu) / s)
        grid = np.linspace(spot * 0.3, spot * 2.2, 3000)
        pay = payoff(legs, grid, units) + offset
        cdf = np.array([P(x) for x in grid])
        pop = float(((pay[1:] + pay[:-1]) / 2 > 0) @ np.diff(cdf) + (pay[0] > 0) * cdf[0] + (pay[-1] > 0) * (1 - cdf[-1]))
    net = -sum((1 if g["side"] == "BUY" else -1) * g["price"] * g["lots"] * units for g in legs)
    mp, ml = float(y.max()), float(y.min())
    # a bought put "maxes out" only if the price goes to zero: treat that like a call's open-ended upside
    open_p = bool(unl_p or (int(y.argmax()) == 0 and ml < 0 and mp > 5 * -ml))
    rr = mp / -ml if not (open_p or unl_l) and ml < 0 < mp else None
    return dict(max_profit=mp, max_loss=ml, unlimited_profit=bool(unl_p), open_profit=open_p, unlimited_loss=bool(unl_l),
                breakevens=be, pop=pop, net=net, rr=rr)
