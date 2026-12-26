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
| `npm install` | Install workspace dependencies | Local / CI |
| `npm run db:migrate` | Run idempotent migrations (`0001`–`0004`) via `MIGRATION_DATABASE_URL` | Local |
| `npm run db:provision-app-role` | Provision/update `tomato_app` role and minimal table/function grants | Local |
| `npm run typecheck` | Typecheck all 4 workspaces | Local / CI |
| `npm run test` | Unit & contract tests (mocked `fetch`; zero quota spent) | Local / CI |
| `npm run test:pg` | Real PostgreSQL 16 + `pgvector` RLS, concurrency & M5 repair tests | Local only |
| `npm run test:live` | Opt-in live provider tests (`RUN_LIVE_PROVIDER_TESTS=true` required) | Manual only |
| `npm run check:gateway-bundle` | `wrangler deploy --dry-run` verification | Local only |

## M5 Guardrails Notes
- **PII redaction** runs unconditionally before blocked-topic checks, embeddings, caching, and provider calls (no env toggle needed).
- **Blocked topics** are read from each authenticated team's `teams.blocked_topics` column (configured via `POST /api/eval/team` or DB provisioning).
- **JSON Schema validation** uses `@cfworker/json-schema` plus static regex safety checks (`safe-regex2` + `redos-detector`, `maxSteps: 2500`, `timeout: 200ms`, quantifier bound `<= 64`, zero `eval`/remote fetch) applied to `pattern` and every `patternProperties` key. Max schema size `32,768` bytes, depth `16`, nodes `500`, local `#/...` `$ref` only. `stream: true` with `response_format.type = "json_schema"` returns `400`.
- No database migration is required for M5 (`usage_ledger` already supports multiple rows per request via `idx_usage_ledger_team_request`).

## M4 Semantic Cache Configuration
- `SEMANTIC_CACHE_ENABLED` (`"true"` / `"false"`, default `"true"`)
- `SEMANTIC_CACHE_SIMILARITY_THRESHOLD` (`[0.5, 1]`, default `"0.92"`)
- `SEMANTIC_CACHE_TTL_SECONDS` (`[1, 86400]`, default `"300"`)
- Requests containing detected PII or any `response_format` automatically bypass semantic caching and embedding generation.

## Enabling Strict INR Budget Enforcement
Set `PROVIDER_COST_PROFILES_JSON`, `USD_TO_INR_RATE`, and `ENFORCE_INR_BUDGET="true"` in local `.dev.vars` (or Worker secrets/vars). Do not commit real secrets or `.dev.vars`.
