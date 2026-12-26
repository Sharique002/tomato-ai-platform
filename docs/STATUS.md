# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 07 / M6 Prompt Registry & Evaluation Engine)
**Budget:** ₹0 local development only

> **Verification scope note:** GitHub Actions CI (`ci.yml`) runs `npm run typecheck` and `npm run test` (unit/contract tests with mocked providers). Real PostgreSQL 16 + `pgvector` tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`.

## Completed Prior Milestones (M1–M5.1)
- **M1:** Locally verified & CI green (`7e4bb5a`, run `51949758117`; Neon Free + Hyperdrive deployment pending)
- **M2:** Implemented, mock-tested & CI green (`843611a`, run `51953399352`)
- **M3 / M3.1:** Locally verified & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`)
- **M4:** Complete locally & CI green (`38d0a58` / `51957353698`, docs `061d32d` / `51960103354`; live Cloudflare embedding call optional/manual)
- **M5 / M5.1:** Complete & CI green (`1185cee` / `51961517854`, M5.1 `d5060c2` / `51980241490`)

## M6 — Prompt Registry & Evaluation Engine
**Status: IMPLEMENTED & LOCALLY VERIFIED** *(11/11 unit files, 82/82 tests; 7/7 real PG16 `tomato_app` tests; Wrangler dry-run `1593.69 KiB / gzip: 278.47 KiB`; CI verified on push)*

| Requirement | Status | Evidence |
|---|---|---|
| Migration `0005_prompt_registry_evaluations.sql` (7 tables, composite tenant FKs, immutability trigger, `FORCE RLS`, minimal `tomato_app` grants) | `LIVE_VERIFIED` (local PG16) | Applied + idempotency rerun (`SKIP`); `prompt_versions` grants `INSERT,SELECT` only; `UPDATE` denied (`42501`) |
| Prompt registry API (`POST/GET /api/prompts`, `/:name`, `/:name/versions`, `/:name/active`, `/:name/promote`) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m6.prompts-evals.test.ts` + `postgres.rls.test.ts` (v1 immutable, v2 promoted, history preserved) |
| Safe single-pass variable renderer (`{{var}}`, schema check, no `eval`, size/type limits) | `IMPLEMENTED` + `TESTED` | `apps/gateway/src/prompts/renderer.ts` + `m6.prompts-evals.test.ts` (template injection treated as data) |
| Dynamic prompt resolution on `POST /v1/chat/completions` (`messages` xor `prompt`, M5/M5.1 applied) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m6.prompts-evals.test.ts` + `postgres.rls.test.ts` (switched v1→v2 with zero redeploy; PII redacted; blocked topic `403`) |
| Eval datasets & cases (`exact_normalized`, `contains`, `json_schema` using M5.1 regex-safe compiler) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m6.prompts-evals.test.ts` (unsafe regex case rejected `400`) + `postgres.rls.test.ts` |
| Sequential 4-way A/B evaluation (`A`–`D`, `<= 5` cases/run, mock default, `ENABLE_LIVE_EVAL_RUNS` gate) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m6.prompts-evals.test.ts` (12 results, error isolation, live `403` when disabled, live mode routes through `/v1/chat/completions`) |
| Metrics (`accuracy_pct`, `avg`/`p50`/`p95`, tokens, honest `null` cost on mock/unavailable) | `IMPLEMENTED` + `TESTED` | `apps/gateway/src/evals/metrics.ts` + `m6.prompts-evals.test.ts` |
| Cross-team isolation across API + PostgreSQL RLS (`tomato_app`, pooled connection reset) | `LIVE_VERIFIED` (local PG16) | `postgres.rls.test.ts` (`0` rows across all 7 M6 tables for Team B & unset; `404` on cross-team API access) |

## Known Limitations (M1–M6)
- Live evaluation runs (`mode: "live"`) are gated behind `ENABLE_LIVE_EVAL_RUNS="true"` and were tested with mocked `fetch` to preserve ₹0 free quotas.
- Mock evaluation results report simulated latencies (`latency_source: "simulated"`) and `estimated_cost_inr: null` (`cost_source: "mock"`) to avoid mixing simulated numbers with real billing.
- Evaluation runs execute synchronously inside the request handler (bounded to `4 × 5 = 20` sequential generations) rather than via a background queue.
- Prior limitations unchanged: live Cloudflare embedding verification optional/manual, no scheduled semantic-cache TTL GC job, `POST /v1/embeddings` remains `501`, remote Neon Free + Hyperdrive deployment pending.

## M7–M8 — Not Started
- **M7:** Tracing, metrics, dashboard and spend visibility
- **M8:** Refund-resolution reference agent
