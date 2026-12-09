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
| `Dockerfile`, `render.yaml` | One Docker image; Render free web service (Singapore) |

## Run locally

```bash
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cd ../frontend && npm install && npm run build
cd .. && ./dev.sh          # API :8000 + React dev server :5173
```

Settings are read from the environment, else from `.env` in this folder or the folder above it:
`upstox_api` or `UPSTOX_ACCESS_TOKEN` (market data), `APP_USER` and `APP_PASSWORD_HASH` (login).

## Hosting (Render, free plan)

`render.yaml` defines the service; every push to `main` redeploys it. In the Render dashboard set one secret,
`GCP_SA_KEY_JSON` (the `paper-reader` service-account key). With it the app reads `upstox_api`, `APP_USER` and
`APP_PASSWORD_HASH` from Google Secret Manager (project `upstox-paper-znbf5`) and backs up to the
`upstox-paper-znbf5-db` bucket: the paper account as `paper_trades_web.db` (separate from the Streamlit app's copy)
and the daily-candle cache under `web-cache/`, because the free plan's disk is wiped whenever it sleeps.

The free service sleeps after ~15 minutes without visitors and takes about a minute to wake. On waking, stops and
targets that would have triggered meanwhile are replayed from 1-minute candles (`catchup.py`).
Optional: `INITIAL_CAPITAL` (default ₹10,00,000).
