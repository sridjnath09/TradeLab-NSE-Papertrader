---
title: Upstox Trader
emoji: 📈
colorFrom: indigo
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# Upstox Trader (paper)

Broker-style paper trading desk with chart analysis, built on Upstox market data. **Paper trading only:** orders go to a
simulated account, and nothing is ever sent to Upstox.

- **Markets**: watchlist with live prices (Upstox WebSocket feed), signals on 9 timeframes (1 min to monthly), chart
  with EMAs, Supertrend, support/resistance and the scanner's entry / stop / targets.
- **Order window**: stock (delivery or intraday), futures (long or short, real exchange margin) and options (buy calls
  or puts), with stop-loss and target pre-filled from the scanner's plan.
- **Portfolio, Orders, P&L**: live P&L, modify stop/target, exit, daily and cumulative P&L.
- A background engine fills limit orders and exits on stop-loss, target and intraday square-off while the server runs.

This is analysis, not financial advice.

## Layout

| Path | What |
|---|---|
| `backend/api/` | FastAPI server: auth, live prices, analysis, trading routes |
| `backend/engine.py`, `market.py`, `scanner/` | Paper engine, Upstox market data, technical analysis (shared with the Streamlit app) |
| `frontend/` | React + TypeScript + Tailwind, TradingView Lightweight Charts |
| `Dockerfile` | One image for Hugging Face Spaces (port 7860) |

## Run locally

```bash
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cd ../frontend && npm install && npm run build
cd .. && ./dev.sh          # API :8000 + React dev server :5173
```

Settings are read from the environment, else from `.env` in this folder or the folder above it:
`upstox_api` or `UPSTOX_ACCESS_TOKEN` (market data), `APP_USER` and `APP_PASSWORD_HASH` (login).

## Hosting (Hugging Face Space, private)

Set these as **Space secrets**: `UPSTOX_ACCESS_TOKEN`, `APP_USER`, `APP_PASSWORD_HASH`. The Space's disk is wiped on
restart, so to keep the paper account also set `GCS_DB_BUCKET` and `GCP_SA_KEY_JSON` (the database is backed up to
Google Cloud Storage as `paper_trades_web.db`, separate from the Streamlit app's copy). Optional: `INITIAL_CAPITAL`
(default ₹10,00,000).
