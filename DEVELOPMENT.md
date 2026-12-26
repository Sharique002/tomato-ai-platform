# Development Guide

## Prerequisites

- Node.js `22` (`>=22.19.0`), npm `>=10.0.0`, Docker Engine (local PG16 lab).

## Local Database Lab (`/home/shari/tomato-ai-lab`)

- Container: `tomato-ai-pgvector` (`pgvector/pgvector:pg16`, `127.0.0.1:55432`, volume `tomato_ai_pgdata`)
- Roles: `tomato` (migration owner only), `tomato_app` (restricted app role, `NOSUPERUSER`, `NOBYPASSRLS`)
- Credentials stay strictly in `/home/shari/tomato-ai-lab/.env.local` (mode `600`). Do not copy into this repo or touch `scaleforge-api`, `scholar_pg`, or `autoops-app`.

## Commands

| Command | Purpose |
|---|---|
| `npm install` | Install workspace dependencies |
| `npm run db:migrate` | Run idempotent migrations (`0001`, `0002`) via `MIGRATION_DATABASE_URL` |
| `npm run db:provision-app-role` | Provision/update `tomato_app` role and minimal table/function grants |
| `npm run typecheck` | Typecheck all 4 workspaces |
| `npm run test` | Unit & contract tests (mocked `fetch`; zero quota spent) |
| `npm run test:pg` | Real PostgreSQL 16 RLS & concurrency tests (`TEST_APP_DATABASE_URL` + optional `TEST_ADMIN_DATABASE_URL`) |
| `npm run test:live` | Opt-in live provider tests (`RUN_LIVE_PROVIDER_TESTS=true` required) |
| `npm run check:gateway-bundle` | `wrangler deploy --dry-run` verification |

## Enabling Strict INR Budget Enforcement

Set these validated variables in local `.dev.vars` (or Worker vars/secrets in production):
- `PROVIDER_COST_PROFILES_JSON` — JSON array matching `ProviderCostProfileSchema` (`provider`, `model`, `inputCostPerMillionUsd`, `outputCostPerMillionUsd`, `source`, `lastVerified`)
- `USD_TO_INR_RATE` — positive decimal conversion rate (e.g. from your verified FX reference)
- `ENFORCE_INR_BUDGET="true"`

Do not commit real secrets or `.dev.vars`.
