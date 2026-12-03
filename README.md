# Multi-Tenant Rate-Limited API Gateway & Analytics Proxy

A production-style, multi-tenant **API Gateway, Reverse Proxy, and Live Observability Platform** built with **Node.js, TypeScript, Fastify, Undici, Redis, PostgreSQL, React, and Docker Compose**.

It protects upstream services from traffic spikes, enforces per-tenant sliding-window rate limits, isolates failing backends with circuit breakers, and streams request telemetry asynchronously into a real-time analytics dashboard—without modifying downstream services.

---

## System Architecture

```mermaid
flowchart LR
    Client["API Clients (X-API-Key)"] --> GW["Fastify API Gateway (:8080)"]

    subgraph HotPath["Gateway Hot Path (Non-Blocking)"]
        Auth["API Key Auth\n(HMAC-SHA256 + Redis Cache)"]
        RL["Sliding-Window Rate Limiter\n(Redis ZSET Lua Script)"]
        CB["Per-Upstream Circuit Breaker\n(CLOSED / OPEN / HALF_OPEN)"]
        Proxy["Undici Reverse Proxy"]
        Auth --> RL --> CB --> Proxy
    end

    GW --> HotPath
    Proxy --> Upstream["Mock Upstream Service (:9000)"]

    subgraph AsyncPipeline["Async Log & Live Telemetry Pipeline"]
        RStream[("Redis Stream\ngateway:request_logs")]
        RPubSub[("Redis Pub/Sub\ngateway:live_events")]
        Worker["Batch Log Worker\n(XREADGROUP -> Batch INSERT)"]
        PG[("PostgreSQL 16\nTenants / Keys / Logs")]
    end

    HotPath -.->|"Fire-and-forget"| RStream
    HotPath -.->|"Live ticks & CB state"| RPubSub
    RStream --> Worker --> PG

    subgraph ControlPlane["Analytics & Control Plane"]
        AdminAPI["Admin & Analytics API\n(/admin/* + SSE /admin/stream)"]
        UI["React + Vite + Recharts\nLive Dashboard (:5173)"]
    end

    PG --> AdminAPI
    RPubSub --> AdminAPI
    AdminAPI <-->|"REST + SSE"| UI
```

---

## Project Specifications

### 1. Services & Tech Stack

| Component | Workspace / Path | Port | Tech Stack | Role |
| :--- | :--- | :--- | :--- | :--- |
| **API Gateway & Analytics** | `services/gateway` | `8080` | Node.js 22, TypeScript, Fastify 5, Undici 7, `ioredis`, `pg`, `zod` | Reverse proxy, auth, rate limiting, circuit breaking, async log worker, admin/analytics API, SSE stream. |
| **Mock Upstream** | `services/mock-upstream` | `9000` | Node.js 22, TypeScript, Fastify 5 | Simulated backend (`/orders`, `/users`) with `/chaos` latency and error injection. |
| **Live Dashboard** | `apps/dashboard` | `5173` | React 18, TypeScript, Vite 6, Tailwind CSS 3, Recharts, Lucide | Real-time KPIs, throughput & latency charts, circuit breaker controls, tenant/key management, live log stream. |
| **Shared Types** | `packages/shared` | — | TypeScript (`@gateway/shared`) | End-to-end shared interfaces across gateway and dashboard. |
| **PostgreSQL** | `docker-compose.yml` | `5432` | `postgres:16-alpine` | Persistent store for tenants, hashed keys, upstreams, and request logs. |
| **Redis** | `docker-compose.yml` | `6379` | `redis:7-alpine` | Atomic rate-limit ZSETs, auth cache, Redis Streams log queue, and Pub/Sub live events. |

---

### 2. Core Engineering Specifications

#### API Key Authentication, Hashing & Zero-Downtime Rotation
- **Key Format:** `gw_live_<48 hex chars>` (24 random bytes via `crypto.randomBytes`). Only the first 16 characters (`key_prefix`) are stored in plaintext for display.
- **Storage:** Raw keys are never persisted. Only `HMAC-SHA256(rawKey, API_KEY_PEPPER)` is stored in `api_keys.key_hash` and compared with `crypto.timingSafeEqual`.
- **Caching:** Validated tenant contexts are cached in Redis (`auth:key:<hash>`, 60s TTL, capped to `expires_at` when rotating).
- **Rotation:** `POST /admin/api-keys/:id/rotate` transactionally mints a new `active` key and marks the old key `rotating` with a configurable grace period (`grace_period_seconds`, default `900s`).
- **Revocation:** `DELETE /admin/api-keys/:id` marks the key `revoked` and immediately deletes its Redis cache entry.
- **No External Keys Required:** All API keys are self-issued by the gateway for local/multi-tenant access control.

#### Sliding-Window Rate Limiting (Redis Lua)
- Implemented atomically in `services/gateway/src/ratelimit/slidingWindow.ts` using a Redis Sorted Set (`rl:sw:<tenantId>`).
- Each request removes expired timestamps (`ZREMRANGEBYSCORE`), checks cardinality (`ZCARD`), and either rejects (`429` + `Retry-After`) or records the current timestamp (`ZADD` + `PEXPIRE`).
- **Response Headers:** `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` (on `429`).
- **Failure Mode:** Configurable via `RATE_LIMIT_FAIL_OPEN` (default `true` to fail-open if Redis is temporarily unreachable).

#### Per-Upstream Circuit Breaker
- State machine (`CLOSED` → `OPEN` → `HALF_OPEN`) tracked per upstream in `services/gateway/src/circuitbreaker/circuitBreaker.ts`.
- **Defaults (per upstream):** `cb_failure_threshold = 5`, `cb_recovery_timeout_ms = 15000`, `cb_half_open_max_requests = 2`, `timeout_ms = 4000`.
- HTTP `5xx`, network errors, and timeouts count as failures.
- When `OPEN`, requests fast-fail immediately with `503 Service Unavailable` and `X-Circuit-State: OPEN`.
- State transitions broadcast `circuit_change` events over Redis Pub/Sub to the dashboard and can be manually reset via `POST /admin/circuits/:upstreamId/reset`.

#### Async Log Pipeline & Analytics
- **Non-Blocking Hot Path:** Every proxied or rejected request (`2xx`, `401`, `429`, `502`, `503`, `504`) fires an async `XADD gateway:request_logs MAXLEN ~ 50000` and `PUBLISH gateway:live_events`.
- **Batch Worker:** `LogWorker` reads from Redis Consumer Group `log-writers` via `XREADGROUP`, buffers up to `LOG_BATCH_SIZE` (`100`) or `LOG_FLUSH_INTERVAL_MS` (`500ms`), and executes a single multi-row parameterized `INSERT INTO request_logs` before `XACK`.
- **Percentile Queries:** PostgreSQL `PERCENTILE_CONT(0.50 / 0.95 / 0.99)` computes latency percentiles and time-bucketed throughput.

---

### 3. Database Schema (`001_init.sql`)

- **`tenants`**: `id (UUID)`, `name`, `slug (UNIQUE)`, `plan`, `rate_limit_rpm`, `rate_limit_window_ms`, `is_active`, `created_at`
- **`api_keys`**: `id (UUID)`, `tenant_id (FK)`, `name`, `key_prefix`, `key_hash (UNIQUE)`, `status (active | rotating | revoked)`, `expires_at`, `last_used_at`, `created_at`
- **`upstreams`**: `id (UUID)`, `name`, `path_prefix (UNIQUE)`, `target_url`, `timeout_ms`, `cb_failure_threshold`, `cb_recovery_timeout_ms`, `cb_half_open_max_requests`, `is_active`, `created_at`
- **`request_logs`**: `id (BIGSERIAL)`, `request_id`, `tenant_id`, `api_key_id`, `upstream_id`, `method`, `path`, `status_code`, `latency_ms`, `rate_limited`, `circuit_state`, `error_message`, `created_at`

---

### 4. API Reference

#### Gateway Proxy & Health
- `GET /health` — Returns PostgreSQL and Redis connectivity status (`200` or `503`).
- `ALL /api/*` (or any configured `upstreams.path_prefix`) — Authenticated via `X-API-Key`, rate-limited, circuit-broken, and proxied to the matching upstream.

#### Control-Plane & Analytics (Requires `X-Admin-Secret` header or `?adminSecret=` for SSE)
- `GET / POST /admin/tenants`, `PATCH /admin/tenants/:id`, `DELETE /admin/tenants/:id` — Create, update RPM quotas, or delete tenants (cascades API keys).
- `GET / POST /admin/api-keys`, `POST /admin/api-keys/:id/rotate`, `DELETE /admin/api-keys/:id` — Manage hashed API keys.
- `GET / POST /admin/upstreams`, `PATCH /admin/upstreams/:id` — Manage upstream routes and circuit breaker thresholds.
- `GET /admin/circuits`, `POST /admin/circuits/:upstreamId/reset` — Inspect and reset circuit breakers.
- `GET /admin/analytics/summary?window=5m|15m|1h|24h` — KPIs, `p50`/`p95`/`p99` latency, and per-tenant breakdown.
- `GET /admin/analytics/timeseries?window=1h&bucket=10s|30s|1m|5m|1h` — Time-bucketed status counts & latency percentiles.
- `GET /admin/analytics/logs?limit=50&tenantId=&status=` — Query recent request logs.
- `GET /admin/stream` — Server-Sent Events (SSE) live stream of requests and circuit state changes.

#### Mock Upstream (`http://localhost:9000`)
- `GET /health`, `GET /orders`, `POST /orders`, `GET /users`
- `GET / POST /chaos` — Configure `{ "delayMs": number, "failureRate": 0..1, "statusCode": number }`.

---

### 5. Environment Variables (`.env.example`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgres://gateway:gateway_pass@localhost:5432/api_gateway` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Gateway HTTP bind address |
| `API_KEY_PEPPER` | `dev-super-secret-pepper-...` | HMAC secret used to hash API keys |
| `ADMIN_SECRET` | `dev-admin-secret` | Secret required by `/admin/*` endpoints |
| `RATE_LIMIT_FAIL_OPEN` | `true` | Allow requests if Redis is unreachable |
| `LOG_BATCH_SIZE` | `100` | Max logs per PostgreSQL batch insert |
| `LOG_FLUSH_INTERVAL_MS` | `500` | Max wait before flushing buffered logs |
| `MOCK_UPSTREAM_PORT` / `URL` | `9000` / `http://localhost:9000` | Mock upstream port and target URL |
| `VITE_API_BASE_URL` | `http://localhost:8080` | Gateway URL used by the React dashboard |
| `VITE_ADMIN_SECRET` | `dev-admin-secret` | Admin secret used by the React dashboard |
| `VITE_MOCK_UPSTREAM_URL` | `http://localhost:9000` | Mock upstream URL for dashboard Chaos controls |

---

## Steps to Run the Project

### Option A: Docker Compose (Recommended)

1. **Create `.env` from the template:**
   ```bash
   cp .env.example .env
   ```

2. **Build and start all 5 services:**
   ```bash
   docker compose up --build -d
   ```
   `gateway-service` automatically runs database migrations (`001_init.sql`) and seeds:
   - **Acme Corp** (`60` RPM)
   - **Beta Labs** (`20` RPM)
   - Upstreams `/api/orders` and `/api/users` → `http://mock-upstream:9000`

3. **Retrieve your seeded API keys:**
   ```bash
   docker logs gateway-service
   ```
   Copy the `gw_live_...` keys printed by `[SEED]`.

4. **Open the Live Dashboard:**
   - Dashboard: [http://localhost:5173](http://localhost:5173)
   - Gateway Health: [http://localhost:8080/health](http://localhost:8080/health)
   - Mock Upstream Health: [http://localhost:9000/health](http://localhost:9000/health)

5. **Stop the stack:**
   ```bash
   docker compose down
   ```
   *(Add `-v` to `docker compose down -v` if you also want to wipe the database and Redis volumes.)*

---

### Option B: Local Development (Without Docker)

Ensure PostgreSQL 16 and Redis 7 are running locally matching `.env`, then run:

```bash
cp .env.example .env
npm install
npm run build
npm run db:migrate
npm run db:seed
npm run dev
```

---

## Testing & Verification

### Testing the Live Deployment (No Local Setup Required)

Anyone can test the deployed project from their own machine using just a browser and a terminal (`curl`)—no Docker, Node.js, or repository clone is needed.

1. **Open the Live Dashboard:**
   - Visit the deployed Dashboard URL (`https://<YOUR-DASHBOARD-URL>`).
   - *Note (Render free tier cold start):* If the backend has been idle for 15+ minutes, the initial load may show a brief connection error for 30–60 seconds while Render wakes up the services. Click **Refresh** until the status badge shows **`SSE connected`**.

2. **Get an API Key from the Dashboard:**
   - Scroll to **Tenants & API Keys** on the dashboard.
   - Create a new API key for **Beta Labs** (`20` RPM, ideal for testing rate limits) or **Acme Corp** (`60` RPM), and copy the generated `gw_live_...` key.

3. **Send Requests from Your Terminal:**
   The live Gateway service is hosted at [`https://gateway-service-jkn2.onrender.com`](https://gateway-service-jkn2.onrender.com/) (health check: [`/health`](https://gateway-service-jkn2.onrender.com/health)):

   - **Normal proxied request (`200 OK` + rate-limit headers):**
     ```bash
     curl -i -H "X-API-Key: <API_KEY>" https://gateway-service-jkn2.onrender.com/api/orders
     ```
     *(If the mock upstream was asleep on Render, the first request may take a few seconds to wake it up.)*

   - **Trigger sliding-window rate limit (`429 Too Many Requests` using Beta Labs @ 20 RPM):**
     ```bash
     for i in $(seq 1 25); do
       curl -s -o /dev/null -w "Request $i -> HTTP %{http_code}\n" \
         -H "X-API-Key: <BETA_LABS_KEY>" \
         https://gateway-service-jkn2.onrender.com/api/orders
     done
     ```
     Requests 1–20 return `200`; requests 21–25 return `429`.

   - **Trip the Circuit Breaker (`503 Service Unavailable`):**
     - Click **`100% 500s (Trip CB)`** in the dashboard's Circuit Breaker / Chaos controls.
     - Run 6 requests from the terminal:
       ```bash
       for i in $(seq 1 6); do
         curl -s -o /dev/null -w "Request $i -> HTTP %{http_code}\n" \
           -H "X-API-Key: <API_KEY>" \
           https://gateway-service-jkn2.onrender.com/api/orders
       done
       ```
       After 5 upstream `500` responses, the 6th request fast-fails with `503` and the circuit flips to **`OPEN`** on the dashboard.
     - Click **`Healthy (25ms)`** and **`Reset`** on the dashboard to recover.

4. **Watch Real-Time Telemetry:**
   - Keep the dashboard open alongside the terminal to watch requests stream into **Live Logs**, **KPI cards**, **Traffic Charts**, and **Circuit Breaker** status via SSE.

### Automated Build & Test Suite
```bash
# Compile shared types, gateway, mock-upstream, and dashboard
npm run build

# Run Vitest unit & integration tests
npm run test
```

### Local `curl` Walkthrough
1. **Normal request:**
   ```bash
   curl -i -H "X-API-Key: <ACME_KEY>" http://localhost:8080/api/orders
   ```
2. **Trigger `429` rate limit (using Beta Labs @ 20 RPM):**
   ```bash
   for i in $(seq 1 25); do
     curl -s -o /dev/null -w "Request $i -> HTTP %{http_code}\n" \
       -H "X-API-Key: <BETA_LABS_KEY>" \
       http://localhost:8080/api/orders
   done
   ```
3. **Trip Circuit Breaker (`503`):**
   - Click **`100% 500s (Trip CB)`** on the dashboard (or `curl -X POST http://localhost:9000/chaos -H 'Content-Type: application/json' -d '{"failureRate":1}'`).
   - Send 6 requests to `http://localhost:8080/api/orders`; after 5 upstream `500`s, the 6th fast-fails with `503`.
   - Click **`Healthy (25ms)`** and **`Reset`** on the dashboard to recover.
