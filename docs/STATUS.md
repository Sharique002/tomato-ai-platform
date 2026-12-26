# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 04.1 / M3 Budget Accounting Hardening)
**Budget:** ₹0 local development only

## M1 — Gateway, Provider Integration, Streaming, Tools & Team API Keys
**Status: LOCALLY VERIFIED** *(public Neon Free + Cloudflare Hyperdrive deployment pending)*
- 35 unit/contract tests, 2 real PG16 RLS tests, 2 live provider tests (`npm run test:live`: Groq `openai/gpt-oss-20b` + Cloudflare `@cf/zai-org/glm-4.7-flash` normal/SSE/tools).

## M2 — Routing, Fallback, Retries, Circuit Breakers & Chaos
**Status: IMPLEMENTED & MOCK-TESTED** *(Phase 03, CI green)*
- All 4 policies (`cheapest`, `fastest`, `best_quality`, `balanced`), explicit model preservation, retries/backoff/`Retry-After`, isolate-local circuit breaker, `X-Tomato-Chaos` both directions, SSE pre-first-event fallback vs mid-stream isolation.

## M3 — Team Budgets, Token Limits & RPM Limits

| Requirement | Status | Evidence |
|---|---|---|
| Versioned migration `0002` (`token_budget`, `api_keys.rpm_limit` backfill, rate windows, usage periods, usage ledger) | `LIVE_VERIFIED` (local PG16) | Applied + idempotency re-verified; all 5 tenant tables have `FORCE ROW LEVEL SECURITY` |
| Per-API-key fixed 1-minute UTC RPM limit (atomic upsert, headers, window reset, key & team isolation) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m3.gateway.test.ts` + real concurrent `Promise.all` race test in `postgres.rls.test.ts` |
| Per-team monthly UTC token budget (atomic reservation, reconciliation, failure/cancel release) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m3.gateway.test.ts` + real concurrent `Promise.all` race test in `postgres.rls.test.ts` |
| INR budget accounting (validated runtime rate-card JSON, FX rate, `cost_is_estimate`, missing pricing rejection) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m3.gateway.test.ts` + real concurrent INR reservation race test in `postgres.rls.test.ts` (zero invented vendor rates) |
| Non-stream & streaming usage capture (present vs absent, Neurons kept separate, zero double-count on retry/fallback) | `TESTED` (mocked) + PG ledger verified | `m3.gateway.test.ts` + `postgres.rls.test.ts` (`completed_usage_unavailable` with `NULL` counts when omitted) |
| Cross-tenant RLS & pooled connection reuse across all 5 tables as restricted `tomato_app` | `LIVE_VERIFIED` (local PG16) | `postgres.rls.test.ts` (`42501` denied on cross-tenant `INSERT`, 0 rows unset & cross-tenant) |

## Known M3 Limitations
- Default `ENFORCE_INR_BUDGET="false"` and no vendor prices are hardcoded; strict INR enforcement requires operator-supplied `PROVIDER_COST_PROFILES_JSON` and `USD_TO_INR_RATE`.
- Migration `0003_estimated_usage_accounting.sql` (applied & idempotency verified): `completed_usage_unavailable` keeps actual token/cost columns `NULL` (`accounting_source = 'reservation_estimate'`) and counts the reservation against monthly budgets via `estimated_tokens_used` / `estimated_spend_inr`; overages are tracked in `overage_tokens` / `overage_cost_inr`.
- `ENFORCE_INR_BUDGET=false` no longer blocks on INR exhaustion even when valid pricing profiles exist (profiles still feed M2 routing and optional ledger estimates); `ENFORCE_INR_BUDGET=true` enforces budgets and rejects missing pricing.
- Pre-request token estimation (`estimateRequestTokens`) uses UTF-8 bytes + framing overhead, defaults omitted output limit to `1024`, and clamps to `128,000` input / `32,768` output (conservative heuristic, not exact vendor tokenization).
- M3 tests use local PostgreSQL 16 + mocked provider `fetch`; remote Neon/Hyperdrive deployment remains pending.

## M4–M8 — Not Started
- **M4:** Tenant-isolated semantic cache
- **M5:** PII redaction, blocked topics and JSON Schema guardrails
- **M6:** Prompt registry, datasets, evaluations and promotion
- **M7:** Tracing, metrics, dashboard and spend visibility
- **M8:** Refund-resolution reference agent
