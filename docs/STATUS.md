# Tomato AI — Status & M1 Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 02B)
**Budget:** ₹0 local development only
**Status Taxonomy:** `IMPLEMENTED` · `TESTED` · `LIVE_VERIFIED`

## M1 Acceptance Matrix

| Requirement | Status | Evidence |
|---|---|---|
| Local PostgreSQL 16 + `pgvector 1.0.0` lab | `LIVE_VERIFIED` | Phase 00-B `tomato-ai-pgvector` (`127.0.0.1:55432`, volume `tomato_ai_pgdata`) |
| Versioned SQL migration (`teams`, `api_keys`, indexes, constraints, `NUMERIC(14,4)`) | `LIVE_VERIFIED` | `0001_teams_and_api_keys.sql` applied & idempotency re-verified on local PostgreSQL 16 |
| Restricted non-owner DB role (`tomato_app`, `NOSUPERUSER`, `NOBYPASSRLS`) | `LIVE_VERIFIED` | Role attributes verified in `pg_roles`; `42501` denied on `schema_migrations` & direct `INSERT` |
| `ENABLE` + `FORCE ROW LEVEL SECURITY` + transaction-local `set_config(..., true)` | `LIVE_VERIFIED` | Verified in `pg_class` / `pg_policies` and pooled single-connection reuse test (`npm run test:pg`) |
| Web Crypto `tmt_` API key generation, SHA-256 hashing & constant-time compare | `TESTED` | Unit tested in `packages/db/tests/db.unit.test.ts`; hash-only DB storage verified in `test:pg` |
| Bearer auth middleware (missing/malformed/invalid/revoked -> OpenAI `401`) | `TESTED` | Verified in `gateway.contract.test.ts` and `postgres.rls.test.ts` |
| `POST /api/eval/team` (flag-gated, optional fields, exact `{ api_key }`) | `LIVE_VERIFIED` (local DB) | Verified `404` when off, `201 { api_key }` when on, defaults + custom fields, persisted in PG |
| `GET /api/eval/providers` (flag-gated, exact provider IDs) | `TESTED` | Returns `404` when off; `200 { providers: ["groq", "cloudflare-workers-ai"] }` when on |
| Team policy & `model: "auto"` / unrecognized model routing | `TESTED` | Verified in `gateway.contract.test.ts` and `postgres.rls.test.ts` (Team A -> `groq`, Team B -> `cloudflare-workers-ai`) |
| `POST /v1/chat/completions` Groq adapter (`openai/gpt-oss-20b`) | `TESTED` (mocked) | External API previously verified; live authenticated gateway test awaiting `GROQ_API_KEY` |
| `POST /v1/chat/completions` Cloudflare adapter (`@cf/zai-org/glm-4.7-flash`) | `TESTED` (mocked) | External API previously verified; live authenticated gateway test awaiting Cloudflare creds |
| SSE streaming & tool calling through authenticated gateway | `TESTED` (mocked) | Live gateway E2E verification pending free-tier credentials (`npm run test:live`) |
| Remote Neon Free PostgreSQL + Cloudflare Hyperdrive deployment | `IMPLEMENTED` (code/config) | `pg` + `nodejs_compat` + `HYPERDRIVE` binding abstraction ready; Neon/CF credentials unavailable locally |

## Overall M1 Verdict

**M1 is NOT marked `LIVE_VERIFIED` / Passed yet.** All code, migrations, RLS protections, auth middleware, evaluator hooks, and PostgreSQL integration tests pass locally; the remaining items to close M1 are:
1. Run `RUN_LIVE_PROVIDER_TESTS=true npm run test:live` with real free-tier `GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN` against the local gateway + `tomato_app` PostgreSQL role.
2. Provision Neon Free PostgreSQL + Cloudflare Hyperdrive (`wrangler hyperdrive create` using Neon's unpooled URL) once remote credentials are available.
