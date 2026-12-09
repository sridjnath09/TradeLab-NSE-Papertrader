#!/bin/zsh
# Local development: Python API on :8000 and the React dev server (live reload) on :5173.
# Open http://localhost:5173  (or, after `npm run build` in frontend/, just http://localhost:8000).
cd "$(dirname "$0")"
backend/.venv/bin/uvicorn api.main:app --app-dir backend --host 0.0.0.0 --port 8000 --reload --reload-dir backend &
API=$!
trap "kill $API" EXIT
export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH"
cd frontend && npm run dev
