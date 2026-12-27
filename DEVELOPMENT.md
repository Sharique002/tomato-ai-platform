# Development Guide

## Prerequisites

- Node.js `22` (`>=22.19.0`), npm `>=10.0.0`, Docker Engine (local PG16 lab).

## Local Database Lab (`/home/shari/tomato-ai-lab`)

- Container: `tomato-ai-pgvector` (`pgvector/pgvector:pg16`, `127.0.0.1:55432`, volume `tomato_ai_pgdata`)
- Roles: `tomato` (migration owner only), `tomato_app` (restricted app role, `NOSUPERUSER`, `NOBYPASSRLS`)
- Credentials stay strictly in `/home/shari/tomato-ai-lab/.env.local` (mode `600`). Do not copy into this repo or touch `scaleforge-api`, `scholar_pg`, or `autoops-app`.

## Commands

| Command | Purpose | Where Run |
|---|---|---|
| `npm ci` | Clean install from lockfile | Local / CI |
| `npm run db:migrate` | Run idempotent migrations (`0001`–`0007`) via `MIGRATION_DATABASE_URL` | Local / Neon |
| `npm run db:provision-app-role` | Provision/update `tomato_app`, revoke `PUBLIC` on all 7 `SECURITY DEFINER` helpers, verify `pgvector` & role ACLs | Local / Neon |
| `node scripts/db-provision-app-role.mjs --verify-only` | Read-only audit of `tomato_app` privileges, `pgvector`, and `SECURITY DEFINER` owner `BYPASSRLS` + `PUBLIC` ACLs | Local / Neon |
| `npm run db:prune-traces` | Explicit trace retention pruning (`--days 30`, `--dry-run`, `--team-id`; never touches `usage_ledger`) | Local / Scheduled |
| `npm run typecheck` | Typecheck all 5 workspaces | Local / CI |
| `npm run test` | Unit & contract tests (mocked `fetch`; zero quota spent) | Local / CI |
| `npm run test:pg` | Real PostgreSQL 16 + `pgvector` RLS, concurrency & M5–M7 tests | Local only |
| `npm run test:live` | Opt-in live provider tests (`RUN_LIVE_PROVIDER_TESTS=true` required) | Manual only |
| `npm run check:gateway-bundle` | `wrangler deploy --dry-run --env=""` bundle check | Local only |
| `npm run dev:refund-agent` | Build & start local HTTP server (`apps/refund-agent/server.mjs`, default `http://127.0.0.1:8788`) | Local |
| `npm run demo:refund-agent` | Run M8 offline deterministic refund-agent demo & 28-scenario mocked/offline eval | Local / CI |
| `node scripts/load-test-stream.mjs` | Reproducible G2 50-concurrent SSE streaming overhead benchmark (mock upstream, ₹0) | Local |

## Zero-Cost Public Deployment Runbook (Live Since December 27, 2026)

> **Production status:** Deployed and verified at commit `76620b56bd305dada30e817732728fbb10ea5405` (CI Run `#21` / `52122669915` — `SUCCESS`):
> - Gateway: `https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/` (Hyperdrive binding `HYPERDRIVE` → Neon PostgreSQL Singapore, `tomato_app`, remote `pgvector 0.8.7`)
> - Refund Agent: `https://tomato-refund-agent.tomato-ai-gateway.workers.dev/` (`TOMATO_GATEWAY` Service Binding; `/health` HTTP `200`, `simulated_only: true`)
>
> Selected free-tier services are used with no paid upgrades intentionally provisioned (not an independently audited zero invoice). Use the commands below for reproduction or redeployment; never enable Workers Paid, Neon Launch, or credit-card overages.

```bash
# 1. Authenticate Wrangler (interactive browser OAuth)
npx wrangler login

# 2. Provision Neon Free Postgres project (via Neon Console, no credit card)
#    Enable pgvector extension in Neon SQL editor:
#      CREATE EXTENSION IF NOT EXISTS vector;
#    Copy Neon's UNPOOLED connection string (neondb_owner) into MIGRATION_DATABASE_URL (shell only, never commit).

# 3. Apply migrations 0001-0007 and create raw-SQL unprivileged tomato_app role
export MIGRATION_DATABASE_URL="<NEON_UNPOOLED_OWNER_URL>"
export TOMATO_APP_DB_PASSWORD="<STRONG_RANDOM_PASSWORD_MIN_16_CHARS>"
npm run db:migrate
npm run db:provision-app-role
node scripts/db-provision-app-role.mjs --verify-only

# 4. Create Cloudflare Hyperdrive config using tomato_app (NEVER neondb_owner)
npx wrangler hyperdrive create tomato-ai-prod \
  --connection-string="postgresql://tomato_app:<TOMATO_APP_DB_PASSWORD>@<NEON_UNPOOLED_HOST>/neondb?sslmode=require"
# Store the returned Hyperdrive ID in [[env.production.hyperdrive]] in apps/gateway/wrangler.toml.

# 5. Upload Gateway secrets and deploy (ENABLE_EVAL_ENDPOINTS="true" in [env.production])
cd apps/gateway
npx wrangler secret put GROQ_API_KEY --env production
npx wrangler secret put CLOUDFLARE_ACCOUNT_ID --env production
npx wrangler secret put CLOUDFLARE_API_TOKEN --env production
npx wrangler secret put TOMATO_ADMIN_API_KEY --env production   # optional high-entropy secret (never tmt_*)
npx wrangler deploy --env production

# 6. Deploy Refund-Resolution Reference Agent Worker (Service Binding TOMATO_GATEWAY, zero provider keys)
cd ../refund-agent
npx wrangler deploy --env production --var GATEWAY_BASE_URL:https://tomato-ai-gateway.tomato-ai-gateway.workers.dev

# 7. Rollback procedure (if a bad deploy occurs)
npx wrangler deployments list --env production
npx wrangler rollback --env production
```

### Post-Deploy Public Verification Checklist (Verified December 27, 2026)
Automated **GitHub Actions CI** (`ci.yml`, Run `#21` / `52122669915`) runs mocked `typecheck` + `test` only. Separate **manual production smoke checks** on December 27, 2026 verified:
1. `GET https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/` & `/health` → `200`, `databaseConfigured: true`, Groq & Workers AI configured (`CLOSED`).
2. `GET https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/api/eval/providers` → `200`, `{"providers":["groq","cloudflare-workers-ai"]}`.
3. `GET https://tomato-refund-agent.tomato-ai-gateway.workers.dev/` & `/health` → `200`, `simulated_only: true`, `direct_provider_access: false`.
4. Live end-to-end `ORD-1002` refund workflow → deterministic `eligible` / `INR 850` / `POL-REFUND-DMG-14`, live **Groq** `openai/gpt-oss-20b` (`3,497 ms`, schema valid, `0` repairs, `10` stages), simulated draft created & approved by `demo-human-reviewer`.
5. Keep live tests minimal to conserve free daily quotas; Cloudflare Workers AI live inference, `/v1/models`, and `/v1/embeddings` remain unverified/unimplemented.

## Reliability & Uptime Checklist Through 31 January 2027 (₹0 Design Objective)

- **Hosting availability:** Cloudflare Workers Free does not apply inactivity sleep (subject to Cloudflare platform availability and the `100,000 req/day` Free limit). Monitor usage in Cloudflare Dashboard → Workers & Pages.
- **Database availability:** Neon Free auto-suspends after 5 min idle and wakes on first query (expect ~1–3s cold-wake latency); stays within `100 CU-hours/mo`, `1 GB` storage, and `5 GB` egress. Run `node scripts/db-prune-traces.mjs --days 30` manually if `request_traces` grows.
- **Provider quota conservation:** Groq Free (~10 RPM / 100 RPD / 8k TPM) and Cloudflare Workers AI Free (10,000 Neurons/day) reset daily (`00:00 UTC`). Never point synthetic load tests or uptime pollers at `POST /v1/chat/completions`; poll `GET /health` only.
- **Data export / backup:** Neon Free retains point-in-time history within free window; take periodic `pg_dump --schema-only` / logical backups locally via `MIGRATION_DATABASE_URL` without committing dumps.
- **Secret rotation & rollback:** Rotate `GROQ_API_KEY`, `CLOUDFLARE_API_TOKEN`, or `TOMATO_ADMIN_API_KEY` via `wrangler secret put --env production` without redeploying code; roll back Worker releases via `wrangler rollback --env production`.
- **No laptop dependency:** Production runs on Cloudflare Workers Free + Neon PostgreSQL (Singapore); neither `localhost` nor this WSL2 session is required.

## M8 Refund-Resolution Reference Agent (Local Mode)

```bash
# Terminal 1: Local gateway (http://127.0.0.1:8787)
npm run dev:gateway

# Terminal 2: Local refund agent (http://127.0.0.1:8788)
npm run dev:refund-agent
# Or explicit clearly-labeled offline mock UI (no real LLM calls):
REFUND_AGENT_MODE=offline_mock npm run dev:refund-agent
```

| Variable | Default | Purpose |
|---|---|---|
| `REFUND_AGENT_HOST` | `127.0.0.1` | Local bind host (IPv4 or IPv6 formatted safely) |
| `REFUND_AGENT_PORT` | `8788` | Local bind port (`0`–`65535`) |
| `TOMATO_GATEWAY_URL` | `http://127.0.0.1:8787` | Local Tomato AI gateway base URL (direct Groq/Cloudflare URLs rejected) |
| `REFUND_AGENT_MODE` | `gateway` | `gateway` or `offline_mock` |
| `GATEWAY_BASE_URL` | *(required on Worker)* | HTTPS Tomato AI Gateway URL for `apps/refund-agent/src/worker.ts` (uses Service Binding `TOMATO_GATEWAY` when bound in production) |

Press `Ctrl+C` (`SIGINT`) or send `SIGTERM` for graceful shutdown.

## M7 Observability, Admin API & Dashboard

- `TOMATO_ADMIN_API_KEY` (secret, optional): enables `/api/admin/observability/*` and `/api/admin/traces` (`503` when unset; never reuse a `tmt_` key).
- Team endpoints (`Authorization: Bearer tmt_<TEAM_KEY>`): `GET /api/observability/{overview,timeseries,providers,models,budget}`, `GET /api/traces`, `GET /api/traces/:trace_id`.
- `GET /dashboard`: memory-only API key, strict CSP, `X-Frame-Options: DENY`, safe `textContent` rendering, explicit `"Partial"` / `"Unavailable"` pricing indicators.
- Trace pruning (dry-run first):
  ```bash
  MIGRATION_DATABASE_URL="postgres://tomato:<PW>@127.0.0.1:55432/tomato_ai" \
    npm run db:prune-traces -- --dry-run --days 30
  ```

## Running `test:pg` Locally

```bash
set -a && source /home/shari/tomato-ai-lab/.env.local && set +a
export TEST_ADMIN_DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:55432/${POSTGRES_DB}"
export TEST_APP_DATABASE_URL="postgres://tomato_app:${TOMATO_APP_DB_PASSWORD}@127.0.0.1:55432/${POSTGRES_DB}"
npm run test:pg
```
