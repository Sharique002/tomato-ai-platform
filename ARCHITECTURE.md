# Tomato AI — Architecture Overview

## Stack & Constraints (₹0 Budget)

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway` and `apps/refund-agent`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:** `groq` (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`, `chat_template_kwargs.enable_thinking=false`; embeddings `@cf/baai/bge-small-en-v1.5`, 384-d)
- **Database:** Production runs on **Neon PostgreSQL (Singapore)** via **Cloudflare Hyperdrive (`HYPERDRIVE`)** with restricted application role `tomato_app` (`NOSUPERUSER`, `NOBYPASSRLS`), `FORCE ROW LEVEL SECURITY`, and remote `pgvector 0.8.7`. Local development lab (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) runs PostgreSQL 16 + `pgvector 1.0.0`.
- **Service-to-service communication:** `apps/refund-agent` invokes `apps/gateway` over Cloudflare Service Binding `TOMATO_GATEWAY` in production (`[[env.production.services]]`).

## Authoritative Milestone Map (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | CI green (`7e4bb5a`) & live on Cloudflare Workers + Neon Singapore (`76620b5`, Dec 27, 2026) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested, CI green & live (both breakers `CLOSED`) |
| **M3 / M3.1** | Team budgets, token limits and RPM limits | Locally verified & CI green |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58`, run `51957353698`) |
| **M5 / M5.1** | PII redaction, blocked topics, nested-field hardening & JSON Schema guardrails | Complete & CI green (`1185cee`, `d5060c2`); live schema validation verified (`ORD-1002`, `0` repairs) |
| **M6 / M6.1** | Prompt registry, datasets, evaluations, promotion & reliability hardening | Complete & CI green (`4f1ba10` / `51990003779`, `694a2e9` / `52010679562`) |
| **M7 / M7.1** | Tracing, metrics, dashboard, spend visibility & ACL/cost-accuracy hardening | Complete & CI green (`ffe6882`, `8a0ade2`, `e6c96b2`) |
| **M8 / M8.1 / M8.2** | Refund-resolution reference agent, item-validation/clock hardening, local HTTP runtime & Worker target | Complete (`eef23c4`, `f662b1b`, `d740629`); live on Cloudflare Workers via `TOMATO_GATEWAY` (`76620b5`, Run `#21`) |

## Production Topology (Deployed December 27, 2026)

```text
Browser / Client
    |
    v
Tomato Refund Agent
    |
    | Cloudflare Service Binding: TOMATO_GATEWAY
    v
Tomato AI Gateway
    |
    +---- Groq
    |
    +---- Cloudflare Workers AI
    |
    +---- Cloudflare Hyperdrive
               |
               v
          Neon PostgreSQL
          + pgvector
```

- **Gateway Worker:** `https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/` (Hono on Cloudflare Workers Free; binds `HYPERDRIVE` pointing to restricted `tomato_app` role on Neon PostgreSQL Singapore with `pgvector 0.8.7`).
- **Refund-Agent Worker:** `https://tomato-refund-agent.tomato-ai-gateway.workers.dev/` (Hono on Cloudflare Workers Free; binds `TOMATO_GATEWAY` Service Binding to `tomato-ai-gateway`; `direct_provider_access: false`).
- **Provider verification scope:** Both `groq` and `cloudflare-workers-ai` are configured with `CLOSED` circuit breakers; the demonstrated live end-to-end production test (`ORD-1002`, `3,497 ms`, schema valid, `0` repairs) ran on **Groq** (`openai/gpt-oss-20b`).

## Internal System Architecture

```mermaid
flowchart TD
  Client["Client / Evaluator"] --> GW["Tomato AI Gateway (Hono Worker)"]
  AgentUI["Demo UI / Reviewer"] --> Agent["apps/refund-agent (Node server or CF Worker)"]
  Agent --> GW
  subgraph DataPlane["Gateway Data Plane"]
    GW --> Sec["Security Headers, Body Limits (16 KiB / 1 MiB), Eval Rate Limit"]
    Sec --> Auth["M1 SHA-256 Bearer Auth + TenantContext"]
    Auth --> Guard["M5/M5.1 PII Redaction, Blocked Topics, JSON Schema + ReDoS"]
    Guard --> Prompt["M6 Prompt Registry Version Resolution"]
    Prompt --> Cache["M4 Semantic Cache (384-d pgvector)"]
    Cache -->|MISS / BYPASS| Budget["M3 Atomic RPM, Token & INR Reservations"]
    Budget --> Route["M2 Routing, Retries, Circuit Breaker & X-Tomato-Chaos"]
  end
  Route --> Groq["Groq (openai/gpt-oss-20b)"]
  Route --> CF["Cloudflare Workers AI (glm-4.7-flash / bge-small-en-v1.5)"]
  GW -.->|waitUntil async| Trace["M7 TraceAccumulator -> request_traces / trace_events"]
  subgraph ControlPlane["PostgreSQL 16 + pgvector (FORCE RLS, tomato_app)"]
    Auth --> DB[("16 Tenant-Isolated Tables + 7 SECURITY DEFINER Helpers")]
    Cache --> DB
    Budget --> DB
    Prompt --> DB
    Trace --> DB
  end
```

## Deployment Architecture & Zero-Cost Hosting Evaluation (Through 31 January 2027)

Official published free-tier limits checked December 2026:

| Service | Free Tier Limits | Credit Card Required? | Auto-Bill / Overage? | Sleep / Pause Behavior | Selected? |
|---|---|---|---|---|---|
| **Cloudflare Workers Free** (Gateway + Refund Agent) | 100,000 req/day, 10 ms CPU/invocation, 128 MB RAM, 50 external subrequests/req, 64 MiB uncompressed bundle (`1.73 MiB` / `0.91 MiB` actual) | No | No (fails at daily cap until 00:00 UTC) | Never sleeps | **Yes (Primary)** |
| **Vercel Hobby** (Gateway + Refund Agent adapters) | 1M invocations/mo, 4 CPU-hrs/mo, 360 GB-hrs/mo, 2 GB / 1 vCPU fixed, 300s max duration, 100 GB transfer, 250 MB bundle | No | No (pauses temporarily; **non-commercial only**) | Fluid Compute cold starts | **Secondary adapter** (`api/index.ts` → `src/vercel.ts`) |
| **Cloudflare Hyperdrive Free** | Included on Workers Free (~20 max origin conns, resets daily 00:00 UTC, zero egress fees) | No | No | Never sleeps | **Yes** — pools Neon connections |
| **Neon Free PostgreSQL** (`pgvector` included) | 1 GB storage/project, 100 CU-hrs/project/month, 5 GB egress/project | No | No (suspends at cap; data not deleted) | Auto-suspends after 5 min idle (cold start on wake; cannot disable on Free) | **Yes** — best ₹0 PG16 + `pgvector` fit |
| **Cloudflare Workers AI Free** | 10,000 Neurons/day (resets 00:00 UTC) | No | No on Free plan | Never sleeps | **Yes** (Provider B + embeddings) |
| **Groq Free** | ~10 RPM, 100 RPD, 8,000 TPM, 200,000 TPD per model (org-scoped) | No | No | N/A | **Yes** (Provider A) |
| *Render Free* (rejected) | 512 MB RAM, 0.1 CPU, 5 GB/mo bandwidth; free PG expires after 30 days | No | Suspends without card | Spins down after 15 min (~50–60s wake) | No — CF Workers avoids cold sleep |
| *Supabase Free* (rejected) | Pauses after 7 days low DB activity | No | No | Auto-pauses after 7 days | No — risk before 31 Jan 2027 |

### Resolving Neon `SECURITY DEFINER` + `FORCE ROW LEVEL SECURITY` Safely

On Neon PostgreSQL, the default owner role `neondb_owner` (and roles created via Neon Console/API/CLI) inherits `neon_superuser`, which carries `BYPASSRLS` (`rolbypassrls = true`).

- **Migrations & ownership only:** Run `npm run db:migrate` and `npm run db:provision-app-role` using `neondb_owner` (`MIGRATION_DATABASE_URL`). Never bind `neondb_owner` to Hyperdrive or the Worker runtime.
- **Runtime application role:** `scripts/db-provision-app-role.mjs` executes raw SQL `CREATE ROLE tomato_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`. Raw SQL roles do **not** inherit `neon_superuser` or `BYPASSRLS`, so `FORCE ROW LEVEL SECURITY` strictly isolates every tenant query.
- **Helper functions:** All 7 `SECURITY DEFINER` helpers (`app_authenticate_api_key`, `app_provision_team_with_key`, and the 5 `app_admin_*` functions) execute under their owner (`neondb_owner` on Neon / `tomato` locally) with `SET search_path = public, pg_temp` and explicit `REVOKE ALL ... FROM PUBLIC`.
- **Automated proof gate:** `node scripts/db-provision-app-role.mjs --verify-only` checks and exits non-zero unless: (1) `tomato_app` has `rolsuper = false`, `rolbypassrls = false`, `rolcreaterole = false`, `rolcreatedb = false`; (2) `pgvector` is installed; (3) all 7 `SECURITY DEFINER` functions have `prosecdef = true`, `public_exec = false`, `app_exec = true`, and `owner_can_bypass_rls = true`.

## Security Controls & Trade-Offs (Phase 09.3)

- **Gateway headers & CORS:** Global middleware emits `x-content-type-options: nosniff` and `referrer-policy: no-referrer`; `GET /dashboard` and refund-agent `GET /` also emit `x-frame-options: DENY`, `cache-control: no-store`, and strict CSP (`default-src 'none'; ...; frame-ancestors 'none'`). No `Access-Control-Allow-Origin` header is emitted (strict same-origin policy).
- **Body-size limits:** `POST /v1/chat/completions` rejects bodies `> 1 MiB` (`413 payload_too_large`, checked via `Content-Length` and actual UTF-8 byte length). `POST /api/eval/team` rejects bodies `> 16 KiB` (`413 payload_too_large`). `apps/refund-agent/server.mjs` rejects bodies `> 1 MiB` cleanly without premature socket reset (`Connection: close` + post-end drain).
- **Public evaluator hook abuse protection:** `POST /api/eval/team` stays open when `ENABLE_EVAL_ENDPOINTS="true"` (`[env.production]`) with exact `{ "api_key": "tmt_..." }` contract, guarded by an isolate-local fixed 60s window limiter (`EVAL_TEAM_RPM_LIMIT`, default `30`/min/IP via `cf-connecting-ip` / `x-forwarded-for`, returns `429 eval_team_rate_limited` with `Retry-After`). Trade-off: isolate-local buckets reset across cold starts/PoPs; Cloudflare WAF rate-limiting rules can harden further at no extra code change.
- **Worker fail-closed entrypoint:** `apps/refund-agent/src/worker.ts` rejects missing or non-HTTPS `GATEWAY_BASE_URL` with `503 gateway_not_configured` (unless `ALLOW_HTTP_GATEWAY="true"` explicitly for local testing).

## Vercel Compatibility & Dual-Runtime Adapters (Phase 09.4)

Only two Cloudflare-specific hooks exist across the entire codebase: `c.executionCtx.waitUntil` (`apps/gateway/src/app.ts`) and optional `env.HYPERDRIVE?.connectionString` (`apps/gateway/src/env.ts`, already falling back to `env.DATABASE_URL`). `packages/providers/src/cloudflare-workers-ai.ts` uses Cloudflare's REST API via `fetch` (no `env.AI` binding required), so M4 semantic cache embeddings (`@cf/baai/bge-small-en-v1.5`) work identically on both runtimes.

- **Because `hono@5.0.6` has no `./vercel` export**, dedicated Web-standard adapters (`apps/gateway/api/index.ts` → `src/vercel.ts` and `apps/refund-agent/api/index.ts` → `src/vercel.ts`) wrap the exact same Hono apps with zero logic duplication, passing `process.env` explicitly as Hono bindings.
- **SSE anti-buffering:** `POST /v1/chat/completions` emits `x-accel-buffering: no` alongside `cache-control: no-cache, no-transform` for reliable streaming across Vercel and reverse proxies.
- **Async traces on Vercel Fluid Compute:** `scheduleTracePersist()` in `apps/gateway/src/observability/tracer.ts` checks `options.traceScheduler` → Cloudflare `executionCtx.waitUntil` → zero-dependency `globalThis[Symbol.for("@vercel/request-context")]?.get?.()?.waitUntil` → `void task`.
- **Database on Vercel:** Point `DATABASE_URL` at Neon's pooled `tomato_app` endpoint (`?sslmode=require`) instead of Hyperdrive. See [DEPLOYMENT.md](DEPLOYMENT.md) for the complete Option A / B / C matrix and terms check.

## G2 Performance Measurement (Mock Upstream, ₹0)

Measured via `node scripts/load-test-stream.mjs` on Node `v22.24.0` (`linux-x64`, 8 CPUs), in-process Hono `app.request()` with in-memory `TeamRepository` and mocked 3-chunk SSE upstream (excludes PostgreSQL/Hyperdrive network RTT and real LLM latency):

| Run / Scenario | Concurrency | Success / Errors | Throughput | Gateway Overhead p50 / p95 / max |
|---|---:|---:|---:|---:|
| Phase 09.3 idle WSL — `mock_upstream_0ms` (cold) | 50 | 50 / 0 (`0%`) | 1298.06 req/s | 24.74 / **30.75** / 31.34 ms |
| Phase 09.3 idle WSL — `mock_upstream_15ms` (warm) | 50 | 50 / 0 (`0%`) | 1550.70 req/s | 10.73 / **13.39** / 13.46 ms |
| Phase 09.4 loaded WSL (`loadavg 1.69`, 50M loop `793.9 ms`) — `0ms` | 50 | 50 / 0 (`0%`) | 413.65–464.77 req/s | 66.30–71.17 / **87.19–91.46** / 89.09–92.75 ms |
| Phase 09.4 loaded WSL (`loadavg 1.69`, 50M loop `793.9 ms`) — `15ms` | 50 | 50 / 0 (`0%`) | 537.82–556.65 req/s | 50.62–55.54 / **54.67–67.30** / 55.36–67.36 ms |

Under unthrottled single-core conditions, isolate overhead stays well under `< 50 ms` p95; under post-restart WSL CPU contention (~3× slower bare JS loop), p95 exceeded 50 ms. Public-edge G2 load testing (50 concurrent streams) has **not** been executed against production in order to preserve free-tier daily quotas; the verified single-request live Groq latency on `ORD-1002` was `3,497 ms` (including upstream LLM inference).

## M7 Observability, Tracing, Metrics & Spend Visibility (`0006` + `0007`)

- **Tables:** `request_traces` and `trace_events` (composite FK `(trace_id, team_id)`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, append-only `SELECT, INSERT` grants for `tomato_app`, 7 indexes).
- **Platform-admin SQL functions:** 5 `SECURITY DEFINER` helpers (`app_admin_observability_{overview,teams,providers,models}`, `app_admin_list_traces`), `PUBLIC` `EXECUTE` revoked via `0007`, guarded in HTTP by constant-time `TOMATO_ADMIN_API_KEY`.
- **Honest pricing coverage:** Every aggregation scope computes `pricing_coverage` (`complete` / `partial` / `unavailable`); partial/unpriced scopes return `null` totals and utilization percentages (never fabricated `0`).
- **Async persistence:** `TraceAccumulator` strips sensitive metadata/prompts/PII (`<= 50` events, `<= 1024 B` metadata) and persists via `executionCtx.waitUntil` (fail-open, isolate-local failure counter).
- **Dashboard (`GET /dashboard`) & pruning (`scripts/db-prune-traces.mjs`):** Zero-dependency HTML, memory-only keys, `createElement` + `textContent` only; pruning never touches `usage_ledger` or `team_usage_periods`.

## M8 Refund-Resolution Reference Agent (`apps/refund-agent`)

```mermaid
flowchart LR
  User["Customer / Demo UI"] --> Agent["apps/refund-agent (Hono / Worker or Node)"]
  Agent --> Tools["Deterministic Tools (lookup_order, get_refund_policy, check_refund_eligibility, calculate_refund_amount)"]
  Agent --> GW["Tomato AI Gateway (/v1/chat/completions, /api/observability/overview)"]
  GW --> M5["M5/M5.1 PII, Blocked Topics, JSON Schema"]
  GW --> M2["M2 Routing, Fallback & Circuit Breaker"]
  M2 --> Providers["Groq / Cloudflare Workers AI"]
  GW --> M7["M7 Async Traces & Spend Visibility"]
  Agent --> Draft["Idempotent Simulated Draft (409 on payload conflict)"]
  Human["Human Reviewer"] --> Gate["approve_refund_draft / reject"]
  Gate --> Draft
```

- **Zero direct provider coupling:** depends only on `@tomato-ai/contracts` and `hono`; `TomatoGatewayClient` rejects `api.groq.com` and `api.cloudflare.com`.
- **Deterministic authority:** exact integer-paise math, `validateRequestedItemIds()` (rejects empty/duplicate/unknown/mixed IDs), `shipping_paise` included only on full refunds, `DraftIdempotencyConflictError` (`409 idempotency_key_conflict`) if an `idempotency_key` is reused with different order/resolution/amount/policy, UTC default clock (`new Date().toISOString()`).
- **Approval, persistence & scope limitations (important):**
  - Drafts and tickets are stored in isolate-local in-memory storage; persistence across Worker restarts or isolate changes is **not** guaranteed.
  - Approval is simulated (`simulated_only: true`) with no real payment integration — do **not** treat this reference app as a production financial processing system.
  - Reviewer identity (`reviewer`) is client-supplied (not a production SSO/IdP implementation), and revoked gateway keys are not independently revalidated on local draft reads/approvals.
  - Cloudflare Workers AI is configured (`CLOSED`), while the demonstrated live production inference (`ORD-1002`) ran on Groq (`openai/gpt-oss-20b`).
  - `/v1/models`, `/v1/embeddings`, Hindi/Devanagari PII handling, shadow traffic, and MCP remain unimplemented.

## Preserved M1–M7.1 Notes
- M6/M6.1: `MAX_EVAL_CASES_PER_DATASET = 50` enforced under `FOR UPDATE`; failed runs finalize with `completed_at` and preserved partial results; `prompt_versions` immutability enforced by both minimal grants (`42501`) and trigger `trg_prompt_versions_immutable` (`55000`).
- M5.1 nested-field PII redaction, blocked-topic scanning, and static regex safety (`safe-regex2` + `redos-detector`, `maxSteps: 2500`, `timeout: 200ms`) unchanged.
- M4 semantic cache bypasses PII-bearing and `response_format` requests.
- `apps/gateway` retry/fallback uses bounded `RETRY_MAX_ATTEMPTS = 2`, timeout `30000 ms`, circuit breaker threshold `3` / cooldown `30000 ms`.
