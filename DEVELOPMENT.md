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
| `npm run db:migrate` | Run idempotent migrations (`0001`–`0005`) via `MIGRATION_DATABASE_URL` | Local |
| `npm run db:provision-app-role` | Provision/update `tomato_app` role and minimal table/function grants | Local |
| `npm run typecheck` | Typecheck all 4 workspaces | Local / CI |
| `npm run test` | Unit & contract tests (mocked `fetch`; zero quota spent) | Local / CI |
| `npm run test:pg` | Real PostgreSQL 16 + `pgvector` RLS, concurrency & M5/M6 tests | Local only |
| `npm run test:live` | Opt-in live provider tests (`RUN_LIVE_PROVIDER_TESTS=true` required) | Manual only |
| `npm run check:gateway-bundle` | `wrangler deploy --dry-run` verification | Local only |

## M6 Prompt Registry & Evaluation API Examples (Fake Placeholder Data)

All M6 endpoints require `Authorization: Bearer tmt_<YOUR_TEST_KEY>`:

```bash
# 1. Create prompt v1 (automatically active)
curl -X POST http://127.0.0.1:8787/api/prompts \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"name":"refund_resolution","system_template":"You are a refund assistant.","user_template":"Order {{order_id}}: {{issue}}","variable_schema":{"order_id":{"type":"string","required":true},"issue":{"type":"string","required":true}}}'

# 2. Add immutable v2 & promote without redeploy
curl -X POST http://127.0.0.1:8787/api/prompts/refund_resolution/versions \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"system_template":"Be concise.","user_template":"Refund {{order_id}}: {{issue}}","variable_schema":{"order_id":{"type":"string","required":true},"issue":{"type":"string","required":true}}}'
curl -X POST http://127.0.0.1:8787/api/prompts/refund_resolution/promote \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"version":2}'

# 3. Invoke active prompt via /v1/chat/completions
curl -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"model":"auto","prompt":{"name":"refund_resolution","variables":{"order_id":"ORD-1001","issue":"Refund not received"}}}'

# 4. Create dataset, add cases, and run 4-way mock A/B eval (<= 5 cases)
curl -X POST http://127.0.0.1:8787/api/eval/datasets \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"name":"refund-smoke"}'
curl -X POST http://127.0.0.1:8787/api/eval/runs \
  -H "Authorization: Bearer tmt_example_fake_key" -H "Content-Type: application/json" \
  -d '{"dataset_id":"<DATASET_UUID>","prompt_name":"refund_resolution","version_a":1,"version_b":2,"case_limit":5,"mode":"mock"}'
```

### Opting Into Live Evaluation Runs (Manual Only)
Live evaluation runs are disabled by default (`ENABLE_LIVE_EVAL_RUNS="false"`). To run live evaluations manually against configured free providers:
1. Set `ENABLE_LIVE_EVAL_RUNS="true"` in untracked `.dev.vars` (or Worker vars).
2. Send `"mode": "live"` explicitly on `POST /api/eval/runs`.
3. Every generation runs through `POST /v1/chat/completions` and counts against RPM and monthly team token/INR budgets.

## M4 & M5 Config Summary
- Semantic cache: `SEMANTIC_CACHE_ENABLED`, `SEMANTIC_CACHE_SIMILARITY_THRESHOLD` (`0.92`), `SEMANTIC_CACHE_TTL_SECONDS` (`300`).
- Strict INR budgets: `ENFORCE_INR_BUDGET="true"` with `PROVIDER_COST_PROFILES_JSON` and `USD_TO_INR_RATE`.
- Never commit `.dev.vars` or real secrets.
