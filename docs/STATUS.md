# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-27 (Mission 20 — Production Deployed & Verified on Cloudflare Workers + Neon Singapore)
**Budget:** ₹0 design objective (selected free-tier services; no paid upgrades intentionally provisioned — not an independently audited zero invoice)

> **Verification scope note:** GitHub Actions CI (`ci.yml`) runs `npm run typecheck` and `npm run test` (unit/contract tests with mocked providers). Real PostgreSQL 16 + `pgvector 1.0.0` tests (`npm run test:pg`), Wrangler dry-runs, Vercel `esbuild` checks, DB ACL audits, and G2 mock-upstream load tests run locally against `/home/shari/tomato-ai-lab`. **Manual production smoke tests** were executed separately against the live Cloudflare Workers + Neon Singapore deployment on December 27, 2026.

## Live Production Deployment & Verification (December 27, 2026)
**Status: LIVE & VERIFIED** *(commit `76620b56bd305dada30e817732728fbb10ea5405`, GitHub Actions Run `#21` / [52122669915](https://github.com/Sharique002/tomato-ai-platform/actions/runs/52122669915) — `SUCCESS`, `Typecheck and Test` ~20s total)*

| Component / Check | Result (December 27, 2026) | Notes |
|---|---|---|
| Tomato AI Gateway (`https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/`) | `LIVE_VERIFIED` | `/` HTTP `200`, `/health` HTTP `200`, `databaseConfigured: true` |
| Providers & breakers | `CONFIGURED` | Groq configured (`CLOSED`), Cloudflare Workers AI configured (`CLOSED`); `/api/eval/providers` returned `groq` & `cloudflare-workers-ai` |
| Neon PostgreSQL + Hyperdrive | `LIVE_VERIFIED` | Singapore region, Hyperdrive binding `HYPERDRIVE`, restricted role `tomato_app`, remote `pgvector 0.8.7` |
| Refund-Resolution Agent (`https://tomato-refund-agent.tomato-ai-gateway.workers.dev/`) | `LIVE_VERIFIED` | `/` HTTP `200`, `/health` HTTP `200`, `simulated_only: true`, `direct_provider_access: false`, Service Binding `TOMATO_GATEWAY` |
| End-to-end live AI refund workflow (`ORD-1002`) | `LIVE_VERIFIED` (Groq) | Ceramic Mug Set (cracked handle) → deterministic `eligible`, `INR 850`, `POL-REFUND-DMG-14` → **Groq** `openai/gpt-oss-20b`, `3,497 ms` gateway latency, JSON Schema valid, `0` repairs, `10` stages, simulated draft approved by `demo-human-reviewer` |
| GitHub Actions CI (`ci.yml`) | `SUCCESS` | Run `#21` (`52122669915`) on `76620b5` — mocked unit/contract suite (~20s total) |

### Prominent Production Limitations
1. Refund Agent drafts and tickets are stored in isolate-local in-memory storage (not durable across Worker restarts/isolates).
2. Refund approval is simulated (`simulated_only: true`), with no real financial transaction or external payment integration.
3. Reviewer authentication is not a production SSO/IdP implementation; reviewer identity is client-supplied (not a production financial processing system).
4. Cloudflare Workers AI is configured (`CLOSED`), but demonstrated live production inference was verified using **Groq** only.
5. `/v1/models`, `/v1/embeddings`, Hindi/Devanagari PII handling, shadow traffic (`G3`), and MCP remain unimplemented.

## Phase 09.4 — Compliance Audit, Vercel Compatibility & Release Candidate *(Historical Snapshot)*
**Status: COMPLETE & CI GREEN** *(`e9b1c10` / run `52110616254`; note: public deployment was blocked at this earlier phase and subsequently completed on 2026-12-27 in `76620b5`)*

| Item | Status | Evidence |
|---|---|---|
| Vercel Node.js Function adapters (`apps/gateway/api/index.ts` → `src/vercel.ts`, `apps/refund-agent/api/index.ts` → `src/vercel.ts`, `vercel.json` for both; zero logic duplication) | `TESTED` + `BUNDLE_VERIFIED` | `apps/gateway/tests/vercel.adapter.test.ts` (3 tests); `esbuild` external bundles: `204.4kb` (gateway) / `56.2kb` (refund-agent) |
| SSE proxy anti-buffering header (`x-accel-buffering: no`) | `TESTED` | `apps/gateway/src/app.ts` + `vercel.adapter.test.ts` |
| Vercel Fluid Compute `waitUntil` bridge (`Symbol.for("@vercel/request-context")`, zero extra deps) | `TESTED` | `apps/gateway/src/observability/tracer.ts` + `vercel.adapter.test.ts` |
| Full verification suite (Phase 09.4) | `PASSED` | `typecheck`: 5/5; `test`: `18/18` files (`107/107`); `test:pg`: `9/9`; `demo:refund-agent`: `8/8` (`28/28` offline scenarios); CF gateway dry-run `1727.16 KiB / gzip: 302.71 KiB`; CF refund-agent dry-run `908.44 KiB / gzip: 150.65 KiB` |
| Honest audit findings | `RECORDED` | M5 prompt-injection detection exists in `apps/refund-agent`, not gateway-wide; M6 4-way eval (`vA/vB × mA/mB`) exists (`mock` default, `live` gated by `ENABLE_LIVE_EVAL_RUNS`); G1 team/key CRUD Admin UI, G3 shadow traffic, MCP, A/B traffic routing, and Hindi PII are not implemented |
| G2 50-stream benchmark reproduction | `MEASURED` | Idle WSL (Phase 09.3): p95 `30.75 ms` cold / `13.39 ms` warm; loaded post-restart WSL (`loadavg 1.69`, 50M loop `793.9 ms`): p95 `87.19–91.46 ms` cold / `54.67–67.30 ms` warm |
| Documentation added | `COMPLETE` | [DEPLOYMENT.md](../DEPLOYMENT.md), [AI_USAGE.md](../AI_USAGE.md), updated `README.md` & `ARCHITECTURE.md` |
| Public HTTPS deployment (Cloudflare / Vercel / Neon) | `BLOCKED` *(at Phase 09.4)* | *Historical:* CLI auth/secrets were absent during Phase 09.4; Cloudflare + Neon + Hyperdrive subsequently deployed on 2026-12-27 (`76620b5`). Vercel adapter remains undeployed. |

## Phase 09.3 — Final Deployment Readiness, Hardening & Submission Prep
**Status: COMPLETE & CI GREEN** *(`92c096a` / run `52028297642`)*

### Preserved Audited Fixes (from Phase 09.2 working tree)
- `apps/refund-agent/server.mjs`: HTTP `413 payload_too_large` handling without premature socket teardown (`Content-Length` pre-check, `req.pause()`, `Connection: close`, post-`end` drain), IPv6 `formatHostForUrl()`, guarded `offline_mock` `JSON.parse`.
- `apps/refund-agent/src/tools.ts` + `agent.ts`: `DraftIdempotencyConflictError` (`409 idempotency_key_conflict`) preventing silent reuse of an idempotency key with different order/resolution/amount/policy.
- `apps/refund-agent/tests/server.integration.test.ts` + `refund-agent.test.ts`: strict `413` assertions (both `Content-Length` and chunked bodies), `shipping_paise` full vs partial refund test, `409` idempotency/double-decision, `404` missing draft, `400` whitespace reviewer.

### New Phase 09.3 Hardening & Verification
| Item | Status | Evidence |
|---|---|---|
| Gateway capability metadata & security headers (`nosniff`, `no-referrer`, `X-Frame-Options: DENY` on `/dashboard` & refund UI; no wildcard CORS) | `TESTED` | `apps/gateway/tests/competition.contracts.test.ts` |
| Body-size caps (`16 KiB` on `/api/eval/team`, `1 MiB` on `/v1/chat/completions`) + isolate-local `EVAL_TEAM_RPM_LIMIT` (`30`/min/IP default, `429 eval_team_rate_limited`) | `TESTED` | `competition.contracts.test.ts` |
| Gateway `[env.production]` Wrangler config (`ENABLE_EVAL_ENDPOINTS = "true"`) + clean default `--env=""` dry-run | `DRY_RUN_VERIFIED` | `1726.66 KiB / gzip: 302.52 KiB` (zero warnings) |
| Refund-Agent Cloudflare Worker entrypoint (`apps/refund-agent/src/worker.ts` + `wrangler.toml`, fail-closed `503` without HTTPS `GATEWAY_BASE_URL`) | `TESTED` + `DRY_RUN_VERIFIED` | `908.44 KiB / gzip: 150.65 KiB` |
| `scripts/db-provision-app-role.mjs --verify-only` (verifies `tomato_app` non-privileged, `pgvector 1.0.0`, all 7 `SECURITY DEFINER` helpers `public_exec=false`, `app_exec=true`, `owner_can_bypass_rls=true`) | `LIVE_VERIFIED` (local PG16) | All 7 functions passed (`owner_name: tomato`, `owner_can_bypass_rls: true`) |
| Full verification suite | `PASSED` | `typecheck`: 5/5 workspaces; `test`: `17/17` files (`104/104`); `test:pg`: `9/9`; `demo:refund-agent`: `8/8` (`28/28` offline scenarios); refund build: `893.5kb` |
| G2 50-concurrent streaming load test (`scripts/load-test-stream.mjs`, mock upstream, ₹0) | `MEASURED` | `50/50` (`0%` error); overhead p50 `24.74 ms` / p95 `30.75 ms` (cold `0ms` mock), p50 `10.73 ms` / p95 `13.39 ms` (warm `15ms` mock) |
| Git history & working-tree secret scan | `CLEAN` | Zero real secrets found (only synthetic test strings & redaction regexes) |
| Public HTTPS deployment (Neon Free + Hyperdrive Free + Cloudflare Workers Free) | `BLOCKED` *(at Phase 09.3)* | *Historical:* unauthenticated prior to 2026-12-27 deployment (`76620b5`). |
| Public incognito browser checks & live 20-point public API checks | `PARTIAL` *(manual smoke tests verified 2026-12-27)* | Gateway `/`, `/health`, `/api/eval/providers`, Refund Agent `/`, `/health`, and `ORD-1002` Groq workflow verified; full 20-point matrix and live Workers AI inference not claimed here. |

## Completed Prior Milestones (M1–M6.1)
- **M1:** Locally verified & CI green (`7e4bb5a`, run `51949758117`); deployed to Cloudflare Workers + Neon Singapore on 2026-12-27 (`76620b5`)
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
- Prior limitations unchanged: live Cloudflare embedding verification optional/manual, no scheduled semantic-cache TTL GC job, `POST /v1/embeddings` remains `501`. *(Historical note: remote Neon + Hyperdrive deployment was completed on 2026-12-27 in `76620b5`.)*
