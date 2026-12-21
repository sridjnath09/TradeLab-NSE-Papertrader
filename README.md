# TradeLab

A paper-trading desk for Indian markets (NSE stocks, F&O and MCX), built on Upstox market data. It shows live prices,
charts, scanners and trade ideas, and lets you place **simulated** orders. **Nothing is ever sent to Upstox as an
order.** This is analysis and practice, not financial advice.

Live app: <https://upstox-trader-web-f1pj.onrender.com> (sign-in required).

This README explains how the project is built: its architecture, how a request travels through the code, the
background jobs, how it is packaged with Docker, and how a `git push` ends up running on Render with Google Cloud
behind it.

---

## Contents

1. [What the app does](#1-what-the-app-does)
2. [Architecture at a glance](#2-architecture-at-a-glance)
3. [Tech stack](#3-tech-stack)
4. [Repository layout](#4-repository-layout)
5. [How an API call flows](#5-how-an-api-call-flows)
6. [Live prices: the WebSocket path](#6-live-prices-the-websocket-path)
7. [Background jobs](#7-background-jobs)
8. [The paper-trading engine](#8-the-paper-trading-engine)
9. [Market data, rate limits and caching](#9-market-data-rate-limits-and-caching)
10. [Secrets and Google Cloud](#10-secrets-and-google-cloud)
11. [How it is dockerized](#11-how-it-is-dockerized)
12. [From git push to Render](#12-from-git-push-to-render)
13. [How the project was developed](#13-how-the-project-was-developed)
14. [Run it locally](#14-run-it-locally)

---

## 1. What the app does

| Page | What you get |
|---|---|
| **Markets** | Watchlist with live prices, charts with EMAs, Supertrend and support/resistance, signals on 9 timeframes, a ticker strip |
| **Scanner** | Top ideas for stocks (positional, swing, intraday, futures, options), MCX (crude, natural gas) and indices; option chain, OI change, Trending OI |
| **Strategies** | Option strategy builder with payoff chart, margin, ideas and adjustments |
| **Portfolio / Orders / P&L** | Paper positions with live P&L, add lots and partial exits, order history, P&L by day and by category |
| **Review** | Read-only view of your real Upstox portfolio (via Upstox's own login) and an AI review of it |

---

## 2. Architecture at a glance

One Docker container runs everything: a **FastAPI** (Python) server that serves both the JSON API and the built
**React** app. The server talks to **Upstox** for market data and to **Google Cloud** for secrets and backups.

```mermaid
flowchart LR
    subgraph Browser["Browser (React app)"]
        UI["Pages and components"]
        RQ["react-query<br/>(fetch + cache)"]
        WS1["WebSocket client<br/>lib/live.ts"]
    end

    subgraph Render["Render web service (Docker, Singapore)"]
        API["FastAPI<br/>api/main.py"]
        MOD["Feature modules<br/>api/*.py"]
        SCN["Scanners<br/>scanner/*.py"]
        ENG["Paper engine<br/>engine.py"]
        BG["Background threads<br/>engine loop, scans, OI"]
        DATA["Market data layer<br/>scanner/data.py, market.py<br/>rate limiter + caches"]
        FEED["Upstox feed client<br/>feed.py"]
        DB[("SQLite<br/>paper_trades.db")]
        CACHE[(".cache/<br/>candles, results")]
    end

    subgraph Upstox["Upstox"]
        REST["REST API v2/v3<br/>quotes, candles, chains, margins"]
        MDF["Market Data Feed v3<br/>(WebSocket)"]
        MCP["Hosted MCP server<br/>(read-only account)"]
    end

    subgraph GCP["Google Cloud"]
        SM["Secret Manager<br/>token, login, API keys"]
        GCS[("Cloud Storage bucket<br/>DB + cache backups")]
    end

    NSE["NSE public files<br/>ban list, event calendar"]
    NEWS["News feeds<br/>Google News, ET, Mint"]
    LLM["Groq / Gemini<br/>(AI review)"]

    UI --> RQ -->|"HTTPS /api/*"| API
    WS1 <-->|"wss /ws"| API
    API --> MOD --> SCN --> DATA
    MOD --> ENG --> DB
    BG --> SCN
    BG --> ENG
    DATA -->|"REST calls"| REST
    FEED <-->|"live ticks"| MDF
    API --> FEED
    MOD --> MCP
    MOD --> NSE
    MOD --> NEWS
    MOD --> LLM
    DATA --> CACHE
    API -.->|"read secrets at start"| SM
    DB -.->|"backup / restore"| GCS
    CACHE -.->|"cachesync"| GCS
```

**Three ways work happens on the server:**

1. **Request/response:** the browser asks `/api/...`, FastAPI answers with JSON.
2. **Streaming:** one WebSocket per browser carries live prices.
3. **Background threads:** jobs that run on their own (the paper engine, scans, OI snapshots), so pages read ready
   results instead of waiting.

---

## 3. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React 18 + TypeScript, Vite, Tailwind CSS | Fast dev server, typed components, utility CSS |
| Data fetching | @tanstack/react-query | Caching, refetching and loading states for every `/api` call |
| Client state | zustand | Small stores: live quotes, UI state |
| Charts | TradingView Lightweight Charts | Candles, lines and histograms that stay fast with live updates |
| Backend | Python 3.14, FastAPI, Uvicorn | Simple typed routes, async WebSocket, runs threads alongside |
| Analysis | pandas, numpy | Indicators, scanners and backtests on daily and intraday candles |
| Market data | upstox-python-sdk | Upstox REST API and Market Data Feed |
| Storage | SQLite (paper account), pickle files (caches) | No database server to run; fits a single small container |
| Cloud | Google Secret Manager, Google Cloud Storage | Secrets outside the code; backups that survive restarts |
| Hosting | Docker on Render (free plan, Singapore) | Builds straight from GitHub; close to Indian exchanges |

---

## 4. Repository layout

```
trader_web/
├── Dockerfile            # two-stage build: React app, then Python server
├── render.yaml           # Render Blueprint: service, region, env vars, health check
├── dev.sh                # local dev: API on :8000 + Vite dev server on :5173
├── backend/
│   ├── api/              # FastAPI app and one module per feature
│   │   ├── main.py       # every route (/api/...), auth guard, /ws, serves the React build
│   │   ├── auth.py       # username/password login, signed session cookie
│   │   ├── live.py       # live quotes + starts all background threads
│   │   ├── trading.py    # order pad, place/modify/exit, portfolio, P&L
│   │   ├── strategy.py   # option strategy builder, margins, payoffs
│   │   ├── futures_live.py, futures_checks.py   # futures picks: contract, margin, OI, news, ban, events
│   │   ├── options_ideas.py, mcx_options.py     # option-buy ideas for stocks and MCX
│   │   ├── trending_oi.py, review.py, ai_review.py, upstox_link.py, ...
│   ├── scanner/          # analysis: data access, indicators, scanners, backtests
│   │   ├── data.py       # Upstox REST calls: rate limiter, daily/intraday caches, HEAVY lock
│   │   ├── universe.py   # instrument master: which stocks, F&O, MCX contracts
│   │   ├── ta.py         # indicators (EMA, RSI, ATR, Supertrend, ...)
│   │   ├── swing.py, futures.py, entries.py, mcx.py, scan.py, bg.py
│   │   └── oi.py, oi_track.py, news.py, nse.py
│   ├── engine.py         # paper-trading engine: orders, fills, positions, charges (SQLite)
│   ├── market.py         # settings + secrets (env, .env, Secret Manager), Upstox client
│   ├── feed.py           # Upstox Market Data Feed (WebSocket) client
│   ├── catchup.py        # replays missed 1-minute candles after the server slept
│   ├── cachesync.py      # copies slow-to-rebuild caches to Cloud Storage
│   ├── cloud.py          # Google Cloud credentials from the GCP_SA_KEY_JSON env var
│   └── requirements.txt
└── frontend/
    ├── index.html, package.json, vite.config.ts, tailwind.config.js
    ├── public/           # logo, Lakshmi–Ganesha image, icons
    └── src/
        ├── main.tsx      # app entry: login check, then the Shell
        ├── components/   # Shell (header + nav), OrderPad, charts, notifications, ...
        ├── pages/        # Markets, Scanner, Strategy, Portfolio, Orders, History (P&L), ...
        └── lib/          # api.ts (HTTP client), live.ts (WebSocket), stores, formatting
```

---

## 5. How an API call flows

Example: you open **Scanner → Stocks → Futures** and the page loads the futures picks.

```mermaid
sequenceDiagram
    autonumber
    participant P as FuturesView.tsx
    participant Q as react-query
    participant A as lib/api.ts
    participant M as FastAPI main.py
    participant AU as auth.require
    participant FU as scanner/futures.py
    participant FL as api/futures_live.py
    participant FC as api/futures_checks.py
    participant D as scanner/data.py
    participant U as Upstox REST

    P->>Q: useQuery(["futures"])
    Q->>A: api.get("/api/futures")
    A->>M: GET /api/futures (session cookie)
    M->>AU: check the signed cookie
    AU-->>M: ok (401 sends the browser to login)
    M->>FU: futures.state()
    FU-->>M: last computed result (from memory or .cache/futures.pkl)
    M->>FL: futures_live.picks(asof)
    FL->>D: quotes for spot + futures contracts
    D->>U: bulk quote (through the rate limiter)
    U-->>D: LTP, OI, bid/ask
    FL->>U: margin for 1 lot
    FL->>FC: risk_block() + checklist()
    FC-->>FL: ban / results / OI / news items
    FL-->>M: picks + removed
    M-->>A: JSON
    A-->>Q: data
    Q-->>P: render pick cards
```

**The pattern every route follows:**

1. **Frontend:** a page calls `api.get("/api/...")` through react-query. `lib/api.ts` sends the session cookie and
   turns errors into readable messages. A `401` tells the app to show the login page.
2. **Route:** `api/main.py` declares the URL. Protected routes carry `dependencies=[Depends(require)]`, which checks the
   HMAC-signed session cookie from `auth.py`.
3. **Feature module:** the route calls a function in `api/*.py` (for example `trading.place_order`,
   `futures_live.picks`).
4. **Analysis or engine:** that module reads results from `scanner/*.py` (which usually already computed them in the
   background) or acts on the paper account in `engine.py`.
5. **Data layer:** anything that needs Upstox goes through `scanner/data.py`, which applies the rate limiter and caches.
6. **Response:** FastAPI returns JSON; react-query caches it and re-renders the page.

Placing a paper order follows the same path: `OrderPad.tsx` → `POST /api/orders` → `trading.py` (validates the lots,
levels and margin) → `engine.place_order()` writes it to SQLite → the engine loop fills it on the next tick.

---

## 6. Live prices: the WebSocket path

```mermaid
sequenceDiagram
    participant B as Browser (lib/live.ts)
    participant S as FastAPI /ws
    participant F as feed.py
    participant U as Upstox Market Data Feed v3

    B->>S: open wss://.../ws
    B->>S: {"sub": [instrument keys on screen]}
    S->>F: subscribe these keys
    F->>U: one shared WebSocket for all subscribers
    U-->>F: ticks (LTP, bid, ask)
    F-->>S: latest price per key (kept in memory)
    S-->>B: price updates
    Note over S,B: keys the feed hasn't delivered recently fall back to one bulk REST quote
```

- **One upstream connection:** the server opens a single Upstox feed and shares it between all browser tabs, so live
  prices don't use the REST rate limit.
- **Subscriptions follow the screen:** the browser subscribes only to instruments currently visible (watchlist, open
  positions, pick cards).
- **Fallback:** prices the feed hasn't sent recently come from one bulk REST quote, cached a few seconds while markets
  are open and 15 minutes while closed.

---

## 7. Background jobs

All background work starts in `api/live.py` → `start()` when the server boots. Each job is a daemon thread.

| Thread | Module | What it does | When |
|---|---|---|---|
| Paper engine | `api/live.py` → `engine.tick()` | Fills limit orders, trails stops, exits on stop-loss / target / intraday square-off | Every few seconds |
| Futures picks | `scanner/futures.py` | Weekly 6-month momentum picks for F&O stocks, replayed on ~3 years for odds and track record | After the close, or every 6 h |
| Swing top 5 | `scanner/swing.py` | Swing picks with plan, odds and track record | After each close |
| Fresh entries | `scanner/entries.py` | Intraday ideas on 5-minute candles | During market hours |
| Scanner | `scanner/bg.py` | Keeps the latest scan for each page anyone viewed recently | Every few minutes, only while viewed |
| OI snapshots | `scanner/oi_track.py` | Index option-chain snapshots for OI change windows | Every 2 minutes from the open |
| Trending OI | `api/trending_oi.py` | Live OI breakout alerts | During market hours |
| Daily candles | `scanner/data.py` (`_sync_daily`) | Tops up the daily candle store | Start-up and daily |

**Memory rule:** the server has only 512 MB, so whole-universe jobs (swing, futures, intraday scan) take the
`data.HEAVY` lock and run one at a time. Background API calls are capped at 70% of the rate budget, so pages always
have room.

---

## 8. The paper-trading engine

`engine.py` is a small broker simulator on SQLite (`backend/data/paper_trades.db`).

```mermaid
stateDiagram-v2
    [*] --> PENDING: place_order()
    PENDING --> FILLED: limit reached / market order
    PENDING --> CANCELLED: you cancel
    FILLED --> OPEN: position created (or averaged into one)
    OPEN --> OPEN: add lots / partial exit / modify stop & target
    OPEN --> CLOSED: stop-loss, target, square-off, manual exit
    CLOSED --> [*]
```

- **Tables:** `orders`, `positions`, `strategies` (option legs), `account` (cash), `notifications`, `swing_recs`, `kv`.
- **Charges:** each order pays Upstox-style charges: ₹20 brokerage plus STT/CTT, exchange fee, SEBI fee, stamp
  duty and GST (`engine.charges`).
- **Margin:** futures and short options block the real exchange margin, fetched from Upstox's margin API.
- **Catch-up:** when the free server sleeps, nothing watches positions. On wake-up `catchup.py` replays the missed
  1-minute candles through the same `tick()` logic, so stops and targets that would have triggered are applied.

---

## 9. Market data, rate limits and caching

Upstox allows about 50 requests per second, 500 per minute and 2,000 per 30 minutes. `scanner/data.py` keeps the app
well inside that:

- **Rate limiter:** `Limiter` enforces 15/s, 400/min and 1,600 per 30 min, at least 20% under Upstox's limits.
- **Daily candle store:** about 2 years of daily candles for ~540 instruments in `.cache/daily_store.pkl`, topped up
  each day instead of re-downloaded.
- **Intraday candles:** past days are saved on disk once a day; only today's candles are fetched again.
- **Results on disk:** scanners save their last result (`swing.pkl`, `futures.pkl`, `entries.pkl`), so a restart shows
  picks at once.
- **Instrument master:** the Upstox instrument file (~140,000 rows) is stream-parsed, keeping only the needed segments
  and fields, which saves a lot of memory.

---

## 10. Secrets and Google Cloud

No secret is ever in the code or the image.

```mermaid
flowchart LR
    R["Render env var<br/>GCP_SA_KEY_JSON<br/>(service-account key)"] --> C["cloud.py<br/>credentials()"]
    C --> SM["Secret Manager<br/>project upstox-paper-znbf5"]
    C --> B[("Bucket upstox-paper-znbf5-db")]
    SM --> V["upstox_api (token)<br/>APP_USER, APP_PASSWORD_HASH<br/>GROQ_API_KEY, GEMINI_API_KEY"]
    B --> D1["paper_trades_web.db<br/>(paper account)"]
    B --> D2["web-cache/<br/>daily candles, MCX contracts, results"]
```

- **How a setting is read:** `market.env_value(name)` looks in the environment first, then a local `.env` file, then
  **Google Secret Manager** (when `GCP_SECRET_PROJECT` is set). Locally you use `.env`; on Render, Secret Manager.
- **The only secret in Render:** `GCP_SA_KEY_JSON`, the key of a read-only service account. With it, `cloud.py`
  builds credentials for both Secret Manager and Cloud Storage.
- **Why Cloud Storage:** the free Render plan wipes the disk whenever the service sleeps or redeploys.
  - The paper database is restored from the bucket on start-up and saved back after changes (`engine.py`).
  - The slow-to-rebuild caches are copied by `cachesync.py` at most every 10 minutes.

---

## 11. How it is dockerized

The `Dockerfile` uses a **two-stage build**: one stage builds the React app, the second runs Python and includes only
the built files.

```dockerfile
# Stage 1: build the React app with Node
FROM node:22-slim AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci                      # exact versions from the lock file
COPY frontend/ ./
RUN npm run build               # -> /web/dist (static HTML/JS/CSS)

# Stage 2: the Python server
FROM python:3.14-slim
ENV TZ=Asia/Kolkata MALLOC_ARENA_MAX=2 FRONTEND_DIST=/app/frontend/dist
RUN pip install -r backend/requirements.txt
COPY backend/ backend/
COPY --from=web /web/dist frontend/dist     # only the built files, no Node in the final image
USER user                                   # not root
CMD uvicorn api.main:app --host 0.0.0.0 --port ${PORT:-10000}
```

(Simplified; see the real `Dockerfile`.)

**Why it's built this way:**
- **Small final image:** it contains Python and the built web files, but not Node or `node_modules`.
- **One port serves everything:** FastAPI serves `/api/*` and `/ws`, and the route `/{path:path}` returns the React
  app. SPA files are sent with `Cache-Control: no-cache`, so a new deploy shows up on the next refresh.
- **Layer caching:** dependency files are copied before source code, so a code-only change doesn't reinstall packages.
- **Nothing local or secret goes in:** `.dockerignore` keeps out `.venv`, `node_modules`, `.cache`, `*.db`, `.env` and
  `.git`.
- **`MALLOC_ARENA_MAX=2`:** stops Python's many threads from each holding their own memory pools, which matters on
  512 MB.
- **`TZ=Asia/Kolkata`:** market-hours logic uses Indian time.

Build and run it yourself:

```bash
docker build -t tradelab .
docker run -p 10000:10000 --env-file .env tradelab
# open http://localhost:10000
```

---

## 12. From git push to Render

```mermaid
flowchart LR
    DEV["Code change<br/>(local)"] -->|"git commit<br/>git push origin main"| GH["GitHub<br/>sridjnath09/upstox-trader-web"]
    PR["Pull request"] -->|"review, merge"| GH
    GH -->|"webhook: new commit on main"| RB["Render build<br/>docker build (Dockerfile)"]
    RB --> RD["Render deploy<br/>start the new container"]
    RD -->|"GET /api/health = 200"| LIVE["Traffic switches<br/>to the new version"]
    LIVE -->|"start-up"| GC["Restore DB + caches<br/>from Cloud Storage"]
```

1. **Commit and push:** changes are committed locally and pushed to `main` on GitHub. Larger changes can come in
   through a **pull request**, which is reviewed and then merged into `main`.
2. **Render notices the push:** `render.yaml` sets `branch: main` and `autoDeploy: true`, so Render's GitHub
   integration starts a build for every new commit on `main`.
3. **Build:** Render runs `docker build` with the `Dockerfile`, using the two stages above.
4. **Health check:** Render starts the new container and waits for `GET /api/health` to return `200`. Only then does it
   send traffic to it, so a broken build never replaces a working one.
5. **Start-up:** the app reads its secrets from Secret Manager, restores the paper database and caches from Cloud
   Storage, and starts the background threads.

**About GitHub Actions:** this repo has **no GitHub Actions workflow**. Render builds the Docker image itself, so no CI
pipeline is needed to deploy. Actions could be added later, for example to run tests or a type check on each pull
request before merging; that's a natural next step, but it isn't part of deployment today.

**Render settings** (from `render.yaml`):

| Setting | Value |
|---|---|
| Service type / runtime | Web service / Docker |
| Plan / region | Free / Singapore |
| Branch / auto-deploy | `main` / on |
| Health check | `/api/health` |
| Env vars | `GCP_SECRET_PROJECT`, `GCS_DB_BUCKET`, `GCS_DB_OBJECT`, `GCP_SA_KEY_JSON` (secret, set in the dashboard) |

**Free-plan behaviour:**
- **Sleeping:** the service sleeps after about 15 minutes without visitors and takes about a minute to wake.
- **Waking:** on waking, `catchup.py` replays missed candles for open positions.
- **Memory:** the plan has 512 MB, which is why the heavy jobs are serialized.

---

## 13. How the project was developed

The app was built in about ten days (10–19 Dec 2026), feature by feature. Each step was a commit on `main` that
redeployed automatically.

| Date | Step |
|---|---|
| 10 Dec | First version: React + FastAPI desk with markets, scanner, options/OI and paper trading; moved hosting to Render; Docker permissions; Google Cloud key handling |
| 10–11 Dec | F&O tools (OI triggers, build-up, straddles), ticker strip, option strategies with adjustments, Trending OI, fresh entries, notification bell |
| 13 Dec | Swing top 5 with track record; read-only real Upstox portfolio; AI portfolio review (Groq/Gemini) |
| 14 Dec | Fixed out-of-memory restarts by stream-parsing the instrument master; first futures top 5 |
| 15 Dec | OI change windows kept across restarts; intraday toggle; faster Trending OI; slimmed the app into **TradeLab** |
| 18 Dec | Option ideas for stocks and MCX; order pad with price-based stops; design refresh; add lots and partial exits; futures rules from the futures-picker skill |
| 19 Dec | P&L by category; futures switched to weekly 6-month momentum after a 10-year test of 14 strategies; confirmation checks (OI, news, board meetings, F&O ban); Lakshmi–Ganesha header in saffron; memory fix for market hours (merged from a pull request) |

**How features were added:**
- **Backend first:** a scanner or engine function in Python, then a route in `api/main.py`.
- **Then the page:** a React page or component that calls the route through react-query.
- **Measured before keeping:** trading rules were backtested before going into the app, and memory was measured
  before each push because of the 512 MB limit.
- **Deployed by pushing:** every push to `main` went live on Render within a few minutes.

---

## 14. Run it locally

```bash
# 1. Backend
cd backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 2. Frontend
cd ../frontend
npm install
npm run build

# 3. Both together (API on :8000, React dev server on :5173 with hot reload)
cd ..
./dev.sh
```

Settings come from the environment, or from `.env` in this folder or the folder above it:

| Setting | What |
|---|---|
| `upstox_api` or `UPSTOX_ACCESS_TOKEN` | Upstox access token for market data |
| `APP_USER`, `APP_PASSWORD_HASH` | Login for the app (scrypt hash) |
| `SCAN_TOKEN` | Optional: read-only token (24+ characters) that scripts send as `Authorization: Bearer <token>`. Accepted only on GET `/api/options`, `/api/options/symbols`, `/api/chain`, `/api/strategy/chain`, `/api/quotes`, `/api/instruments`, `/api/trending-oi`, `/api/mcx-options`, `/api/options-ideas`, and not with `force` or `refresh`. `GET /api/options` also works with no credentials, limited to 30 calls a minute per address and 120 in total (429 beyond) |
| `GROQ_API_KEY`, `GEMINI_API_KEY` | Optional: AI portfolio review |
| `INITIAL_CAPITAL` | Optional: paper account size (default ₹10,00,000) |

Without `GCS_DB_BUCKET` the app runs fully locally: the database and caches stay in `backend/data/` and
`backend/.cache/`.
