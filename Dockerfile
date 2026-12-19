# One container (Render, or any Docker host): builds the React app, then runs the FastAPI server that serves it.
FROM node:22-slim AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.14-slim
ENV TZ=Asia/Kolkata PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 FRONTEND_DIST=/app/frontend/dist
# Many worker threads: cap glibc's per-thread memory arenas so freed memory is reused instead of piling up
# (the 512 MB plan was being killed for memory during market hours).
ENV MALLOC_ARENA_MAX=2
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 1000 user
WORKDIR /app
COPY backend/requirements.txt backend/requirements.txt
RUN pip install -r backend/requirements.txt
COPY --chown=user backend/ backend/
COPY --from=web --chown=user /web/dist frontend/dist
# the app writes its cache (.cache/) and paper database (data/) inside backend/, so the app user must own it
RUN mkdir -p backend/.cache backend/data && chown -R user:user /app
USER user
WORKDIR /app/backend
EXPOSE 10000
# the host sets PORT (Render: 10000)
CMD exec uvicorn api.main:app --host 0.0.0.0 --port ${PORT:-10000} --proxy-headers --forwarded-allow-ips '*' 
