# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-27 (Phase 09.2 / M8 Local Runtime & Demonstration Closure)
**Budget:** ₹0 local development only

> **Verification scope note:** GitHub Actions CI (`ci.yml`) runs `npm run typecheck` and `npm run test` (unit/contract tests with mocked providers). Real PostgreSQL 16 + `pgvector` tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`.

## Completed Prior Milestones (M1–M6.1)
- **M1:** Locally verified & CI green (`7e4bb5a`, run `51949758117`; Neon Free + Hyperdrive deployment pending)
- **M2:** Implemented, mock-tested & CI green (`843611a`, run `51953399352`)
- **M3 / M3.1:** Locally verified & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`)
- **M4:** Complete locally & CI green (`38d0a58` / `51957353698`, docs `061d32d` / `51960103354`; live Cloudflare embedding call optional/manual)
- **M5 / M5.1:** Complete & CI green (`1185cee` / `51961517854`, M5.1 `d5060c2` / `51980241490`)
- **M6 / M6.1:** Complete & CI green (`4f1ba10` / `51990003779`, M6.1 `694a2e9` / `52010679562`: transactional 50-case dataset cap under `FOR UPDATE`, failed evaluation run lifecycle with `completed_at` and preserved combo `A` results, and trigger-level SQLSTATE `55000` immutability verification)

## M7 — Observability, Distributed Tracing, Dashboard & Spend Visibility
**Status: COMPLETE & CI GREEN** *(`ffe6882` / run `52012837143`)*

## M8 — Refund-Resolution Reference Agent (`apps/refund-agent`)
**Status: COMPLETE & CI GREEN** *(`eef23c4` / run `52017921245`)*

## M8.1 — Refund Safety & Validation Hardening
**Status: COMPLETE & CI GREEN** *(`f662b1b` / run `52018921972`)*

## M8.2 — Local Runtime & Demonstration Closure
**Status: IMPLEMENTED & LOCALLY VERIFIED** *(16/16 unit/HTTP files, 100/100 tests; 9/9 real PG16 `tomato_app` tests; live HTTP smoke test on `127.0.0.1:8788` passed with graceful `SIGTERM` shutdown; Wrangler dry-run verified; CI verified on push)*

| Requirement | Status | Evidence |
|---|---|---|
| Node.js 22 HTTP server entrypoint (`apps/refund-agent/server.mjs`) wrapping `createRefundAgentApp()` | `LIVE_VERIFIED` (local `127.0.0.1:8788`) | Bundled via `esbuild` (zero new npm deps); validates host/port/gateway URL; rejects direct Groq/Cloudflare URLs |
| Separate `npm run dev:refund-agent` while preserving `npm run demo:refund-agent` | `LIVE_VERIFIED` | Both commands verified independently |
| Explicit execution modes (`gateway` default vs `offline_mock` labeled `[OFFLINE MOCK — not a real LLM response]`) | `TESTED` + `LIVE_VERIFIED` | `/health` exposes `execution_mode` & `mocked_responses` |
| Gateway connection failure fails closed (`503 gateway_unreachable`, zero draft created) | `TESTED` | `apps/refund-agent/tests/server.integration.test.ts` |
| Cross-request state persistence, body limit (`413`), CSP headers, and graceful `SIGINT`/`SIGTERM` shutdown | `TESTED` + `LIVE_VERIFIED` | Real TCP HTTP integration test + live port `8788` smoke test (`resolve` → `approve` → `SIGTERM`) |

| Requirement | Status | Evidence |
|---|---|---|
| Deterministic `requested_item_ids` validation (rejects empty `[]`, duplicates, unknown IDs, mixed valid/unknown; zero-value monetary draft prevention) | `TESTED` | `validateRequestedItemIds()` + `create_refund_draft()` guard + unit/HTTP regression tests (`refund-agent.test.ts`) |
| Default clock changed to current UTC timestamp (`new Date().toISOString()`) with injected `REFERENCE_CLOCK_ISO` in deterministic tests | `TESTED` | `tools.ts` + `agent.ts` + explicit 19-day vs 41-day expiry tests |
| 28-scenario mocked/offline evaluation dataset (23 preserved + 5 item-selection regressions) | `TESTED` | `REFUND_EVAL_DATASET`: `28/28` (`100%` mocked/offline scenario pass rate; not live model accuracy) |
| Team key vs reviewer auth, client-supplied reviewer names, simulated approval, and revoked-key revalidation limits documented | `IMPLEMENTED` | `ARCHITECTURE.md`, `DEVELOPMENT.md`, `docs/STATUS.md` |

## M8 Known Limitations
- Drafts and audit tickets inside `apps/refund-agent` use a tenant-scoped in-memory store for zero-cost demonstration (no persistent payment ledger or external payment gateway).
- Team API-key authentication is not reviewer authentication: `reviewer` names are client-supplied strings, approvals are simulated (`simulated: true`), and revoked gateway keys are not independently revalidated on every local draft read/approval operation. Separate reviewer SSO/IdP auth + token introspection is recommended before production use.
- Prompt-injection detection uses deterministic local regex patterns as defense-in-depth alongside hard deterministic tool rules and human approval gates.
- Automated tests and `npm run demo:refund-agent` report mocked/offline scenario pass rates using mocked upstream provider responses (not live model accuracy) to preserve the ₹0 free-quota constraint.

## M7.1 — Security & Cost-Accuracy Hardening
**Status: COMPLETE & CI GREEN** *(`8a0ade2` / run `52014146622`; Phase 08.2 `e6c96b2` / run `52016543044`)*

| Requirement | Status | Evidence |
|---|---|---|
| Migration `0007_m7_admin_function_permissions.sql` revoking `PUBLIC` `EXECUTE` on all 5 `SECURITY DEFINER` admin functions | `LIVE_VERIFIED` (local PG16) | Applied + idempotency rerun (`SKIP`); `proacl = {tomato=X/tomato,tomato_app=X/tomato}`; `public_exec = f`; `tomato_app_exec = t`; unrelated unprivileged role denied (`42501`) on all 5 functions |
| `scripts/db-provision-app-role.mjs` revokes `PUBLIC` before granting `EXECUTE` to `tomato_app` | `LIVE_VERIFIED` (local PG16) | Re-run confirmed `proacl` contains no `=X/` default `PUBLIC` grant |
| Per-scope pricing completeness (`complete` / `partial` / `unavailable`) across overview, provider, model, daily, budget (`by_provider`, `by_model`, `daily_spend`), and all 4 admin SQL functions | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m7.observability.test.ts` + `postgres.rls.test.ts` verify complete vs partial/null handling, unpriced counts, and separate reservation estimates across `getTeamModels()`, budget `by_model`, `getAdminProviders()`, and `getAdminModels()` (zero production defects found) |
| Dashboard incomplete-pricing states & safe DOM rendering | `TESTED` | Displays `"Partial — some provider usage is unpriced"` and `"Unavailable — pricing configuration or usage data missing"` |
| Gateway admin API auth (`TOMATO_ADMIN_API_KEY`) & team tenant isolation preserved | `TESTED` + `LIVE_VERIFIED` (local PG16) | Missing/invalid key `401`, valid key `200`, cross-team reads denied |

## Prior M7 Evidence Table

| Requirement | Status | Evidence |
|---|---|---|
| Migration `0006_observability_tracing.sql` (`request_traces`, `trace_events`, composite FK, 7 indexes, `FORCE RLS`, append-only `tomato_app` grants, 5 read-only `SECURITY DEFINER` admin functions) | `LIVE_VERIFIED` (local PG16) | Applied + idempotency rerun (`SKIP`); `tomato_app` grants `INSERT,SELECT` only; `UPDATE`/`DELETE` denied (`42501`); composite FK denied (`23503`) |
| Independent trace UUID, bounded events (`<= 50`), metadata sanitization (`<= 1024 B`, no prompts/PII/secrets) | `TESTED` | `apps/gateway/src/observability/tracer.ts` + `m7.observability.test.ts` |
| End-to-end tracing across success, validation error, blocked topic, RPM, budget, prompt, retry/fallback, chaos, cache HIT/MISS, and streaming TTFD/completion | `TESTED` | `m7.observability.test.ts` (M2 `onTraceEvent` hook, duplicate `x-request-id` distinct UUIDs, cache HIT has `usage_available: false`) |
| Non-blocking async persistence (`waitUntil` / injectable `traceScheduler`, fail-open) | `TESTED` | `m7.observability.test.ts` (response returns before flush; simulated persist failure leaves HTTP 200 intact & increments counter) |
| SQL-side metrics (`PERCENTILE_CONT` P50/P95, cache hit rate excl. bypasses, synthetic exclusion, timeseries, provider/model breakdowns, keyset pagination) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m7.observability.test.ts` + `postgres.rls.test.ts` (`EXPLAIN` confirms `idx_request_traces_team_started` eligibility) |
| Authoritative spend visibility (reads `teams`, `team_usage_periods`, `usage_ledger`; separates provider-reported estimate, reservation estimate, reserved, and `null` unpriced) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m7.observability.test.ts` + `postgres.rls.test.ts` (Team B unpriced returns `null`, never `0`) |
| Team isolation & separate constant-time `TOMATO_ADMIN_API_KEY` platform-admin APIs | `TESTED` + `LIVE_VERIFIED` (local PG16) | Unset disables (`503`), `tmt_` key rejected (`401`), invalid token (`401`), cross-team `/api/traces/:id` returns `404`, pooled connection reset verified |
| Zero-dependency browser dashboard (`GET /dashboard`, strict CSP, memory-only key, safe DOM rendering) | `TESTED` | `m7.observability.test.ts` (200 HTML, CSP `default-src 'none'`, no `localStorage`, no `sessionStorage`, no `innerHTML`) |
| Explicit trace retention pruning (`scripts/db-prune-traces.mjs`) | `LIVE_VERIFIED` (dry-run) | `--dry-run --days 30` returned `wouldDelete: 0`; never touches `usage_ledger` or `team_usage_periods` |

## Prior Limitations (M1–M7.1)
- `persistFailureCounter` is isolate-local in Cloudflare Workers (not globally aggregated).
- Unauthenticated `401` requests have no trusted `team_id` and are not persisted in tenant-scoped `request_traces`.
- Admin overview endpoint returns `{}` for `status_distribution` (detailed status distribution is returned on team overview).
- Remote Neon deployment caveat: `app_admin_*` `SECURITY DEFINER` functions require an owner with `BYPASSRLS` (or separate `ADMIN_DATABASE_URL`) when `FORCE RLS` is enabled.
- Trace retention pruning is manual/opt-in via `scripts/db-prune-traces.mjs` (no automatic cron configured).
- Prior limitations unchanged: live Cloudflare embedding verification optional/manual, no scheduled semantic-cache TTL GC job, `POST /v1/embeddings` remains `501`, remote Neon Free + Hyperdrive deployment pending.
