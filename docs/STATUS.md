# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 05 / M4 Tenant-Isolated Semantic Cache)
**Budget:** ₹0 local development only

## M1 — Gateway, Provider Integration, Streaming, Tools & Team API Keys
**Status: LOCALLY VERIFIED & CI GREEN** *(run `51949758117` on `7e4bb5a`; public Neon Free + Cloudflare Hyperdrive deployment pending)*
- 35 unit/contract tests, 2 real PG16 RLS tests, 2 live provider tests (`npm run test:live`: Groq `openai/gpt-oss-20b` + Cloudflare `@cf/zai-org/glm-4.7-flash` normal/SSE/tools).

## M2 — Routing, Fallback, Retries, Circuit Breakers & Chaos
**Status: IMPLEMENTED & MOCK-TESTED, CI GREEN** *(Phase 03, run `51953399352` on `843611a`)*
- All 4 policies (`cheapest`, `fastest`, `best_quality`, `balanced`), explicit model preservation, retries/backoff/`Retry-After`, isolate-local circuit breaker, `X-Tomato-Chaos` both directions, SSE pre-first-event fallback vs mid-stream isolation.

## M3 — Team Budgets, Token Limits & RPM Limits
**Status: IMPLEMENTED, LOCALLY VERIFIED & CI GREEN** *(Phase 04 run `51954620745` on `b2b744f`; Phase 04.1 run `51955641700` on `b4ee5c2`; mocked providers + real local PG16 RLS/concurrency)*
- Migrations `0002_budgets_usage_and_rate_limits.sql` and `0003_estimated_usage_accounting.sql` applied and idempotency verified.
- Per-key fixed-window UTC RPM limits, monthly UTC team token budgets with atomic reservation/reconciliation, strict `ENFORCE_INR_BUDGET` toggle, estimated-usage tracking for `completed_usage_unavailable` with `NULL` actuals, overage tracking, and pooled-connection RLS across 5 tables.

## M4 — Tenant-Isolated Semantic Cache
**Status: COMPLETE (LOCALLY VERIFIED & CI GREEN)** *(commit `38d0a58417708f57650e37958dc300092550df73`, GitHub Actions run `51957353698` — `completed`/`success`; mocked embeddings in CI, live Cloudflare embedding call optional/manual)*

| Requirement | Status | Evidence |
|---|---|---|
| Cloudflare Workers AI `@cf/baai/bge-small-en-v1.5` (384-d) REST embedding adapter | `IMPLEMENTED` + `TESTED` (mocked) | `packages/providers/src/cloudflare-workers-ai.ts` + `providers.test.ts` (shape, dimension, zero vector, `429`, timeout, secret-redacted `401`->`502`). Live embedding call not run in CI to preserve free quota. |
| Migration `0004_semantic_cache.sql` (`semantic_cache_entries` `vector(384)`, `semantic_cache_stats`, `FORCE RLS`) | `LIVE_VERIFIED` (local PG16) | Applied + idempotency re-verified (`SKIP` on rerun); `tomato_app` retains `NOSUPERUSER`, `NOBYPASSRLS`; all 7 policies active. |
| Exact tenant-filtered cosine similarity search (threshold `0.92`, TTL `300s`, no HNSW/IVFFlat) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m4.semantic-cache.test.ts` (exact, cos `0.95` hit, `0.919`/`0.92` boundary, TTL expiry, context fingerprint) + `postgres.rls.test.ts` (cos `0.95` hit on real `pgvector`, expiry, `hit_count`/`last_hit_at`). |
| Eligibility & privacy bypass (streaming, tools, multi-turn, `user`, oversized, obvious PII, chaos) | `IMPLEMENTED` + `TESTED` | `m4.semantic-cache.test.ts` verifies `BYPASS`, no raw prompt stored, no failed/empty response cached. |
| Fail-open on embedding error / `429` quota exhaustion / timeout / cache DB failure | `IMPLEMENTED` + `TESTED` | `m4.semantic-cache.test.ts` verifies `BYPASS`, `embedding_errors` counter, normal M2/M3 response served. |
| Gateway hit semantics (fresh `id`/`created`, omitted `usage`, no M3 budget charge, no breaker/EWMA update) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m4.semantic-cache.test.ts` + `postgres.rls.test.ts` (`tokensUsed` unchanged on hit, `chatcmpl_cache_` prefix, `usage` omitted). |
| Team-scoped `GET /api/cache/stats` (`hits / (hits + misses)`, bypasses excluded) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m4.semantic-cache.test.ts` (`401` unauth, bypasses excluded) + `postgres.rls.test.ts` (Team A vs Team B isolated). |
| Cross-tenant RLS & pooled connection reset via `tomato_app` | `LIVE_VERIFIED` (local PG16) | `postgres.rls.test.ts` (`42501` denied on cross-tenant `INSERT`, 0 rows unset & cross-tenant after `COMMIT`). |

## Known M4 Limitations
- Routine tests and CI use deterministic mocked 384-d embeddings to avoid consuming Cloudflare Workers AI free Neuron quota; live end-to-end embedding verification against Cloudflare remains optional/manual.
- Exact tenant-filtered sequential cosine search is used intentionally; HNSW/IVFFlat is deferred until measured latency warrants it and filtered recall is validated.
- Regex PII bypass (email, phone, Aadhaar, PAN) is only a basic cache-safety guard and does not replace M5 PII redaction / blocked-topic guardrails.
- Expired rows are excluded at query time (`expires_at > now`) and not yet garbage-collected by a scheduled background job.
- `POST /v1/embeddings` remains `501 not implemented`; remote Neon Free + Cloudflare Hyperdrive deployment remains pending.

## M5–M8 — Not Started
- **M5:** PII redaction, blocked topics and JSON Schema guardrails
- **M6:** Prompt registry, datasets, evaluations and promotion
- **M7:** Tracing, metrics, dashboard and spend visibility
- **M8:** Refund-resolution reference agent
