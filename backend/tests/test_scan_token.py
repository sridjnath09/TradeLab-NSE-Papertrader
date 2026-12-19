"""The read-only scan token: accepted only on the GET market-data routes, never on anything else.

Run from backend/:  python -m pytest tests -q   (needs pytest and httpx besides requirements.txt)
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("TZ", "Asia/Kolkata")

from fastapi.testclient import TestClient  # noqa: E402

from api import auth, main, mcx_options, scanner_api, strategy, trading  # noqa: E402

TOKEN = "t" * 40
SCAN_ROUTES = {"/api/instruments", "/api/quotes", "/api/chain", "/api/strategy/chain", "/api/options-ideas",
               "/api/mcx-options", "/api/options/symbols", "/api/options", "/api/trending-oi"}


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(auth, "configured", lambda: True)              # login is set up, so nothing runs open
    monkeypatch.setattr(auth, "_scan_token", lambda: TOKEN)
    monkeypatch.setattr(scanner_api, "option_symbols", lambda seg: ["NIFTY 50"])
    monkeypatch.setattr(strategy, "chain", lambda symbol, expiry: dict(symbol=symbol, rows=[], positions=[{"id": 1}]))
    monkeypatch.setattr(trading, "portfolio", lambda: dict(secret=True))
    monkeypatch.setattr(mcx_options.ideas, "cache_clear", lambda: pytest.fail("a scan cleared the MCX cache"))
    return TestClient(main.app)                                        # no `with`: the live feed isn't started


def bearer(t=TOKEN):
    return {"Authorization": f"Bearer {t}"}


def test_token_only_on_the_listed_get_routes():
    got = {}
    for r in main.app.routes:
        deps = {d.call for d in getattr(getattr(r, "dependant", None), "dependencies", [])}
        if main.require_read in deps:
            got[r.path] = r.methods
    assert set(got) == SCAN_ROUTES
    assert all(m == {"GET"} for m in got.values())


def test_scan_token_reads_market_data(client):
    assert client.get("/api/options/symbols").status_code == 401
    r = client.get("/api/options/symbols", headers=bearer())
    assert r.status_code == 200 and r.json() == ["NIFTY 50"]


@pytest.mark.parametrize("header", ["Bearer wrong", f"Basic {TOKEN}", TOKEN, f"Bearer {TOKEN}x", ""])
def test_bad_headers_rejected(client, header):
    assert client.get("/api/options/symbols", headers={"Authorization": header}).status_code == 401


@pytest.mark.parametrize("method,path", [("get", "/api/portfolio"), ("get", "/api/orders"), ("get", "/api/settings"),
                                         ("get", "/api/history"), ("get", "/api/upstox/status"),
                                         ("get", "/api/oichange?symbol=NIFTY%2050"), ("post", "/api/orders"),
                                         ("post", "/api/strategy/place"), ("post", "/api/account/reset"),
                                         ("post", "/api/upstox/forget"), ("put", "/api/watchlist")])
def test_token_refused_elsewhere(client, method, path):
    assert getattr(client, method)(path, headers=bearer()).status_code == 401


@pytest.mark.parametrize("path", ["/api/mcx-options?force=true", "/api/options-ideas?force=1",
                                  "/api/trending-oi?symbol=NIFTY%2050&refresh=true"])
def test_no_force_or_refresh_with_token(client, path):
    assert client.get(path, headers=bearer()).status_code == 403


def test_strategy_chain_hides_positions_from_scans(client):
    r = client.get("/api/strategy/chain?symbol=NIFTY%2050", headers=bearer())
    assert r.status_code == 200 and r.json()["positions"] == []


@pytest.mark.parametrize("value", ["", "short-token"])
def test_token_off_when_unset_or_short(client, monkeypatch, value):
    monkeypatch.setattr(auth, "_scan_token", lambda: value)
    assert client.get("/api/options/symbols", headers=bearer(value)).status_code == 401
