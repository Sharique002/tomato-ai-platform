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
| `npm run db:migrate` | Run idempotent migrations (`0001`–`0007`) via `MIGRATION_DATABASE_URL` | Local |
| `npm run db:provision-app-role` | Provision/update `tomato_app`, revoke `PUBLIC` on admin functions, and apply minimal grants | Local |
| `npm run db:prune-traces` | Explicit trace retention pruning (`--days 30`, `--dry-run`, `--team-id`; never touches `usage_ledger`) | Local / Scheduled |
| `npm run typecheck` | Typecheck all 4 workspaces | Local / CI |
| `npm run test` | Unit & contract tests (mocked `fetch`; zero quota spent) | Local / CI |
| `npm run test:pg` | Real PostgreSQL 16 + `pgvector` RLS, concurrency & M5–M7 tests | Local only |
| `npm run test:live` | Opt-in live provider tests (`RUN_LIVE_PROVIDER_TESTS=true` required) | Manual only |
| `npm run check:gateway-bundle` | `wrangler deploy --dry-run` verification | Local only |
| `npm run dev:refund-agent` | Build & start local HTTP server (`apps/refund-agent/server.mjs`, default `http://127.0.0.1:8788`) | Local |
| `npm run demo:refund-agent` | Run M8 offline deterministic refund-agent demo & 28-scenario mocked/offline eval | Local / CI |

## M8 Refund-Resolution Reference Agent (`apps/refund-agent`)

### Starting Both Servers Locally
```bash
# Terminal 1: Start local Tomato AI gateway (default http://127.0.0.1:8787)
npm run dev:gateway

# Terminal 2: Start Refund-Resolution Reference Agent (default http://127.0.0.1:8788)
npm run dev:refund-agent
```
Open **`http://127.0.0.1:8788/`** in a browser. Enter a Tomato AI team API key (`tmt_...`, held strictly in page JS memory — never stored in `localStorage`, cookies, or URLs).

### Zero-Cost Execution Modes
- **`REFUND_AGENT_MODE=gateway` (default):** sends requests to `TOMATO_GATEWAY_URL` (`http://127.0.0.1:8787`). Optional live provider inference runs only through the local gateway when provider keys are configured in untracked `.dev.vars`.
- **`REFUND_AGENT_MODE=offline_mock` (opt-in local UI demo):** returns explicitly labeled `[OFFLINE MOCK — not a real LLM response]` explanations and `x-tomato-provider: offline-mock` headers without calling a real LLM or requiring the gateway.
- **`npm run demo:refund-agent`:** runs the offline automated tests and 28-scenario mocked evaluation (`100%` mocked/offline scenario pass rate — not live model accuracy).

### Refund-Agent Environment Variables & Shutdown
| Variable | Default | Purpose |
|---|---|---|
| `REFUND_AGENT_HOST` | `127.0.0.1` | Bind host |
| `REFUND_AGENT_PORT` | `8788` | Bind port (`0`–`65535`) |
| `TOMATO_GATEWAY_URL` | `http://127.0.0.1:8787` | Local Tomato AI gateway base URL (direct Groq/Cloudflare URLs rejected) |
| `REFUND_AGENT_MODE` | `gateway` | `gateway` or `offline_mock` |

Press `Ctrl+C` (`SIGINT`) or send `SIGTERM` for graceful shutdown (`server.closeIdleConnections()` + `server.close()`).

### Offline Automated Demonstration (₹0 Spend, Zero Live Calls)
```bash
npm run demo:refund-agent
```
Runs the full M8 deterministic tool suite, item-selection validation tests, clock-injection expiry checks, human-approval gate tests, **28-scenario mocked/offline evaluation dataset** (`100%` mocked/offline scenario pass rate — **not** live model accuracy), and an end-to-end integration test (`Refund-Resolution Agent → Tomato AI Gateway`) verifying M1 auth, M5 PII redaction & `json_schema` validation, M6 active prompt resolution, and M7 async trace persistence.

### Auth & Reviewer Limitations (Local Reference App)
- Team API keys authenticate the calling team against Tomato AI gateway (`POST /v1/chat/completions`, `GET /api/observability/overview`); they do not authenticate human reviewers.
- `reviewer` names on `/approve` and `/reject` are client-supplied strings and approvals are simulated (`simulated: true`), not verified real-world authorizations.
- Revoked gateway API keys are not independently revalidated on every local in-memory draft/ticket read or approval operation. Production deployments should add separate reviewer SSO/RBAC and gateway key/session introspection.

### Endpoints (`apps/refund-agent`)
- `GET /` — Focused local HTML demo UI (CSP `default-src 'none'`, memory-only team API key, safe `textContent` DOM rendering)
- `GET /health` — Agent health (`direct_provider_access: false`, `simulated_only: true`)
- `GET /api/orders` — Deterministic fixture orders (`ORD-1001` through `ORD-1010`)
- `POST /api/refunds/resolve` — Runs the 10-step workflow through Tomato AI gateway (`Authorization: Bearer tmt_...`)
- `GET /api/refunds/tickets` / `GET /api/refunds/drafts` — Team-scoped audit tickets and simulated drafts
- `POST /api/refunds/drafts/:draft_id/approve` / `reject` — Explicit human-only decision gate (`{ "reviewer": "...", "note": "..." }`)
- `GET /api/observability/summary` — Proxies team-scoped `GET /api/observability/overview` on Tomato AI gateway

### Example Refund Workflow Request
```bash
curl -X POST http://127.0.0.1:8788/api/refunds/resolve \
  -H "Authorization: Bearer tmt_example_fake_key" \
  -H "Content-Type: application/json" \
  -d '{"order_id":"ORD-1002","customer_message":"Ceramic mug arrived cracked.","evidence_provided":true}'
```
Returns deterministic `resolution` (`refund_recommended`, `INR 850`, `POL-REFUND-DMG-14`, `requires_human_approval: true`), itemized `calculation`, simulated `draft` (`pending_human_approval`), and `gateway_audit` headers (`x-request-id`, `x-tomato-provider`, `x-tomato-model`, `x-tomato-schema-validated`).

## M7 Observability, Admin API & Dashboard

### Environment Variables
- `TOMATO_ADMIN_API_KEY` (secret, optional): enables platform-admin endpoints (`/api/admin/observability/*`, `/api/admin/traces`). Leave unset to keep admin endpoints disabled (`503 admin_observability_disabled`). Never reuse a team `tmt_` API key.

### Team-Scoped Endpoints (`Authorization: Bearer tmt_<TEAM_KEY>`)
- `GET /api/observability/overview?start=&end=&provider=&model=&outcome=&status_code=&cache_status=&prompt_name=`
- `GET /api/observability/timeseries?start=&end=` (hourly buckets for `<= 2` days, daily buckets up to `31` days)
- `GET /api/observability/providers?start=&end=`
- `GET /api/observability/models?start=&end=`
- `GET /api/observability/budget?period=YYYY-MM-01`
- `GET /api/traces?start=&end=&limit=25&cursor=`
- `GET /api/traces/:trace_id` (returns `404` for traces owned by another team)

### Platform-Admin Endpoints (`Authorization: Bearer <TOMATO_ADMIN_API_KEY>`)
- `GET /api/admin/observability/overview`
- `GET /api/admin/observability/teams?period=YYYY-MM-01`
- `GET /api/admin/observability/providers`
- `GET /api/admin/observability/models`
- `GET /api/admin/traces?team_id=<UUID>&limit=25&cursor=`

### Pricing Coverage Semantics (M7.1)
All observability spend endpoints return `pricing_coverage` (`"complete"` | `"partial"` | `"unavailable"`), `priced_reported_count`, and `unpriced_reported_count` scoped precisely to that endpoint/group (team, provider, model, day, window, or monthly period). Totals and spend utilization percentages return `null` whenever coverage is `"partial"` or unpriced provider-reported rows exist, preventing partial sums from appearing complete. Reservation estimates (`completed_usage_unavailable`) and outstanding reservations remain separate fields.

### Browser Dashboard (`GET /dashboard`)
1. Open `http://127.0.0.1:8787/dashboard` in a browser while running the gateway locally.
2. Select **Team View** (paste a `tmt_...` key) or **Platform Admin** (paste `TOMATO_ADMIN_API_KEY`), then click **Connect**.
3. The key stays strictly in page JS memory and is cleared on refresh or via **Clear Key**. No external CDNs, cookies, `localStorage`, or `sessionStorage` are used.

### Trace Retention Pruning (Manual / Dry-Run First)
```bash
MIGRATION_DATABASE_URL="postgres://tomato:<PW>@127.0.0.1:55432/tomato_ai" \
  npm run db:prune-traces -- --dry-run --days 30
```
`db-prune-traces.mjs` deletes only old `request_traces` rows (cascading `trace_events`). It never modifies `usage_ledger` or `team_usage_periods`.

## M6 Prompt Registry & Evaluation API Examples
All M6 endpoints require `Authorization: Bearer tmt_<YOUR_TEST_KEY>` (`POST/GET /api/prompts`, `/:name/versions`, `/:name/promote`, `POST /api/eval/datasets`, `/:id/cases`, `POST/GET /api/eval/runs`). `POST /api/eval/runs` defaults to `"mode": "mock"`; live evaluations require `ENABLE_LIVE_EVAL_RUNS="true"` and explicit `"mode": "live"`.

## M4 & M5 Config Summary
- Semantic cache: `SEMANTIC_CACHE_ENABLED`, `SEMANTIC_CACHE_SIMILARITY_THRESHOLD` (`0.92`), `SEMANTIC_CACHE_TTL_SECONDS` (`300`).
- Strict INR budgets: `ENFORCE_INR_BUDGET="true"` with `PROVIDER_COST_PROFILES_JSON` and `USD_TO_INR_RATE`.
- Never commit `.dev.vars` or real secrets.
