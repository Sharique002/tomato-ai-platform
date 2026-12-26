# Tomato AI — Architecture Overview

## Stack & Constraints (₹0 Budget)

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:** `groq` (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`, `chat_template_kwargs.enable_thinking=false`; embeddings `@cf/baai/bge-small-en-v1.5`, 384-d)
- **Database:** Local PostgreSQL 16 + `pgvector 1.0.0` (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) via restricted `tomato_app` role (`NOSUPERUSER`, `NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY`. Remote target: Neon Free (unpooled origin) + Cloudflare Hyperdrive (not yet deployed).

## Authoritative Milestone Map (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified & CI green (Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested & CI green |
| **M3 / M3.1** | Team budgets, token limits and RPM limits | Locally verified & CI green |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58`, run `51957353698`) |
| **M5 / M5.1** | PII redaction, blocked topics, nested-field hardening & JSON Schema guardrails | Complete & CI green (`1185cee`, `d5060c2`) |
| **M6 / M6.1** | Prompt registry, datasets, evaluations, promotion & reliability hardening | Complete & CI green (`4f1ba10` / `51990003779`, `694a2e9` / `52010679562`) |
| **M7 / M7.1** | Tracing, metrics, dashboard, spend visibility & ACL/cost-accuracy hardening | Complete & CI green (`ffe6882`, `8a0ade2`, `e6c96b2`) |
| **M8 / M8.1 / M8.2** | Refund-resolution reference agent, item-validation/clock hardening & local Node HTTP runtime | Complete (`eef23c4`, `f662b1b`); M8.2 HTTP server (`127.0.0.1:8788`) verified |

## M7 Observability, Tracing, Metrics & Spend Visibility (`0006_observability_tracing.sql`)

### Database Schema & Tenant Isolation (16 RLS-forced tenant tables total)
- **Tables:** `request_traces` and `trace_events`, linked via composite foreign key `(trace_id, team_id)` referencing `request_traces(id, team_id)` so cross-team event insertion is impossible at the database level.
- **RLS & Append-Only Grants:** Both tables enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped to `app.current_team_id`. `tomato_app` holds `SELECT, INSERT` only — no `UPDATE` or `DELETE` privileges (`42501`).
- **Indexes:** `idx_request_traces_team_started`, `idx_request_traces_started`, `idx_request_traces_team_provider_started`, `idx_request_traces_team_model_started`, `idx_request_traces_team_request_id`, `idx_request_traces_created_at`, `idx_trace_events_team_trace_seq`.
- **Platform-Admin Read-Only Functions (`0006` + `0007`):** 5 `SECURITY DEFINER` SQL functions (`SET search_path = public, pg_temp`): `app_admin_observability_overview`, `app_admin_observability_teams`, `app_admin_observability_providers`, `app_admin_observability_models`, `app_admin_list_traces`. Migration `0007_m7_admin_function_permissions.sql` and `scripts/db-provision-app-role.mjs` explicitly execute `REVOKE ALL ON FUNCTION ... FROM PUBLIC;` before granting `EXECUTE` strictly to `tomato_app` (`proacl = {tomato=X/tomato,tomato_app=X/tomato}`, `has_function_privilege('public', oid, 'EXECUTE') = false`). The gateway still enforces constant-time `TOMATO_ADMIN_API_KEY` verification before calling them.
  - **Remote Neon caveat:** Locally `tomato` owns these functions with `rolsuper=t, rolbypassrls=t`. On Neon (where standard owners may lack `BYPASSRLS`), provision a dedicated `BYPASSRLS` definer role or separate `ADMIN_DATABASE_URL` so admin cross-team functions do not return empty rows under `FORCE RLS`.

### Tracing & Async Persistence Pipeline
- Every authenticated `POST /v1/chat/completions` call generates an independent trace UUID (`crypto.randomUUID()`), preserving the client/middleware `x-request-id` without assuming uniqueness.
- Unauthenticated calls lack a `team_id` and are not inserted into tenant-scoped `request_traces` (preventing orphan rows).
- **Sensitive data exclusion:** `TraceAccumulator` (`apps/gateway/src/observability/tracer.ts`) never stores raw prompts, messages, API keys, authorization headers, raw provider error bodies, or embeddings. Metadata keys matching sensitive patterns are dropped, strings are PII-redacted and truncated (`<= 160` chars), metadata payloads are capped at `1024` bytes, and traces are capped at `50` chronological events.
- **M2 integration:** `packages/providers/src/resilience/retry.ts` exposes an optional backward-compatible `onTraceEvent` hook capturing `provider_attempt`, `provider_failed`, `provider_retry`, `provider_fallback`, `provider_circuit_skipped`, `provider_chaos_injected`, and `provider_completed`.
- **SSE streaming:** Zero additional buffering. `time_to_first_data_ms` (TTFD) is captured immediately after `executeStreamWithResilience` opens on the first valid SSE event (`stream_first_data`); final latency, usage, and `stream_completed`/`stream_cancelled`/`provider_failed` + `usage_settled` flush inside `onStreamComplete`.
- **Eventual consistency:** Trace writes run asynchronously via Cloudflare `executionCtx.waitUntil` (or injectable `traceScheduler` in deterministic tests). Persistence failures fail open (zero response impact, zero unhandled rejections, counted in isolate-local `getTracePersistFailureCount()`).

### Metrics, Authoritative Spend & Dashboard
- All percentiles (`PERCENTILE_CONT(0.5)` / `PERCENTILE_CONT(0.95)`) and aggregates run inside PostgreSQL SQL and exclude `is_synthetic = TRUE`.
- **Spend visibility & pricing coverage (M7.1):** Reads strictly from authoritative `teams`, `team_usage_periods`, and `usage_ledger` — never inventing prices, FX rates, or invoices. Every aggregation scope (overview, team, provider, model, daily spend bucket, monthly budget period, and all 4 admin aggregate SQL functions) computes `pricing_coverage`:
  - `complete`: all `provider_reported` rows in that scope have `estimated_cost_inr IS NOT NULL` → returns estimated INR total and utilization percentage.
  - `partial`: some `provider_reported` rows are priced and some are unpriced → returns `null` for the complete total and utilization percentage alongside `priced_reported_count` / `unpriced_reported_count`.
  - `unavailable`: zero `provider_reported` rows have calculated prices → returns `null` (never fabricated `0`).
  - Reservation-derived estimates (`completed_usage_unavailable`) and outstanding reservations remain strictly separate from provider-reported spend estimates.
- **Dashboard (`GET /dashboard`):** Self-contained zero-dependency HTML/CSS/JS with strict CSP (`default-src 'none'; ...; connect-src 'self'`), `cache-control: no-store`, `x-content-type-options: nosniff`, and safe DOM rendering (`createElement` + `textContent` only). Explicitly displays `"Partial — some provider usage is unpriced"` and `"Unavailable — pricing configuration or usage data missing"` rather than rendering partial totals or fabricated zeroes. API keys stay strictly in JavaScript page memory via password input (never `localStorage`, `sessionStorage`, cookies, or URLs).
- **Retention:** Explicit opt-in script `scripts/db-prune-traces.mjs` (`--days 30`, `--dry-run`, `--team-id`) prunes `request_traces` (cascading `trace_events`) without ever touching `usage_ledger` or `team_usage_periods`.

## M8 Refund-Resolution Reference Agent (`apps/refund-agent`)

```mermaid
flowchart LR
  User["Customer / Demo UI"] --> Agent["apps/refund-agent (Hono)"]
  Agent --> Tools["Deterministic Tools (lookup_order, get_refund_policy, check_refund_eligibility, calculate_refund_amount)"]
  Agent --> GW["Tomato AI Gateway (/v1/chat/completions, /api/observability/overview)"]
  GW --> M5["M5/M5.1 PII Redaction, Blocked Topics, JSON Schema"]
  GW --> M6["M6 Prompt Registry (Optional)"]
  GW --> M2["M2 Routing, Fallback & Circuit Breaker"]
  M2 --> Providers["Groq / Cloudflare Workers AI"]
  GW --> M7["M7 Async Traces & Spend Visibility (PG16)"]
  Agent --> Draft["Idempotent Simulated Draft (pending_human_approval)"]
  Human["Human Reviewer"] --> Gate["approve_refund_draft / reject"]
  Gate --> Draft
```

### Architectural & Security Decisions
- **Local HTTP runtime (M8.2):** `apps/refund-agent/server.mjs` wraps `createRefundAgentApp()` using Node.js 22 `node:http` (bundled via already-installed `esbuild` to gitignored `dist/index.mjs` — zero new npm deps). Defaults to `127.0.0.1:8788` targeting `http://127.0.0.1:8787`, persists `RefundWorkflowStore` across HTTP requests, enforces a 1 MiB body limit (`413`), handles `SIGINT`/`SIGTERM` gracefully, and supports explicit `REFUND_AGENT_MODE=gateway` (default) vs `offline_mock` (explicitly labeled `[OFFLINE MOCK — not a real LLM response]`). Gateway connectivity errors fail closed with `503 gateway_unreachable` (no draft created).
- **Zero direct provider coupling:** `apps/refund-agent` depends only on `@tomato-ai/contracts` and `hono` (zero `@tomato-ai/providers` or `@tomato-ai/db` imports). `TomatoGatewayClient` explicitly throws if configured with `api.groq.com` or `api.cloudflare.com`.
- **Untrusted customer input:** Customer messages are delimited strictly inside JSON data — never concatenated as system instructions. Prompt-injection heuristics flag override attempts and escalate cleanly without creating a draft.
- **Deterministic authority (no LLM override):** Exact integer-paise arithmetic, policy selection, eligibility, currency (`INR`), and `requires_human_approval` are always locked to deterministic tool outputs. Any LLM attempt to alter financial amounts, eligibility, or approval flags is blocked (`model_override_blocked = true`), and malformed JSON falls back safely to a deterministic explanation.
- **Human approval separation:** `create_refund_draft` is idempotent by `(teamScopeKey, idempotencyKey)` and always initializes status as `pending_human_approval` (`simulated: true`). Only explicit human endpoints (`/approve`, `/reject`) with a `reviewer` can finalize a draft; decided drafts cannot be re-decided (`409`).
- **Item-selection validation & UTC clock (M8.1):** `validateRequestedItemIds()` rejects empty arrays (`[]`), duplicate item IDs, unknown item IDs, and mixed valid/unknown selections (`information_required`, zero amount, no draft). Full-versus-partial refund status and exact integer-paise totals derive solely from the validated unique subset. `create_refund_draft()` rejects zero-value monetary drafts defensively. Production defaults use current UTC time (`new Date().toISOString()`); tests inject `REFERENCE_CLOCK_ISO` explicitly.
- **Approval & authentication limitations (M8.1):**
  - Team API-key authentication (`Authorization: Bearer tmt_...`) identifies the product team calling the Tomato AI gateway; it does **not** authenticate individual human reviewers.
  - Reviewer names (`reviewer`) supplied to `/api/refunds/drafts/:draft_id/approve` and `/reject` are currently client-supplied strings.
  - Approval transitions are simulated only (`simulated: true`) — not verified real-world financial authorizations or payment executions.
  - Revoked gateway team API keys are revalidated when `/api/refunds/resolve` or `/api/observability/summary` calls the gateway, **not** independently revalidated against the gateway on every local in-memory draft/ticket read or approval operation.
  - **Production recommendation:** Integrate separate reviewer SSO/IdP authentication with RBAC and server-side token/session verification before enabling real refund workflows.
- **Tenant isolation & privacy:** Drafts and audit tickets are namespaced by SHA-256 hash of the caller's Bearer token (raw keys and raw customer emails/PII are never stored in the agent audit log). Gateway authentication (`401`), blocked topics (`403`), and RPM/budget limits (`429`) fail closed before draft creation.

## Preserved M1–M7.1 Notes
- M6/M6.1: `MAX_EVAL_CASES_PER_DATASET = 50` enforced transactionally under `FOR UPDATE`; evaluation runs transition to `failed` with `completed_at` on unrecoverable errors while preserving partial results; `prompt_versions` immutability enforced by both minimal grants (`42501`) and trigger `trg_prompt_versions_immutable` (`55000`).
- M5.1 nested-field PII redaction, blocked-topic scanning, and static regex safety (`safe-regex2` + `redos-detector`, `maxSteps: 2500`, `timeout: 200ms`) remain unchanged.
- M4 semantic cache continues bypassing PII-bearing and `response_format` requests.
- Circuit breaker, EWMA latency tracker, and `persistFailureCounter` remain isolate-local; Neon Free + Hyperdrive deployment and live Cloudflare embedding verification remain pending.
