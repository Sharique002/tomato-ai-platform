# Development Guide

## Prerequisites

- **Node.js:** `22` (`>=22.19.0`; pinned in `.node-version`)
- **npm:** `>=10.0.0`
- **WSL2 / Ubuntu 24.04** (recommended on Windows 11)
- **Docker Engine** (for the Phase 00-B local PostgreSQL 16 + pgvector lab)

## Local Database Preservation (Phase 00-B + 02B)

- Directory: `/home/shari/tomato-ai-lab`
- Container: `tomato-ai-pgvector` (`pgvector/pgvector:pg16`, `127.0.0.1:55432`)
- Database: `tomato_ai`, volume: `tomato_ai_pgdata`
- Roles:
  - `tomato` — migration owner/superuser (migrations & role setup ONLY; never used in Worker runtime)
  - `tomato_app` — restricted non-owner application role (`NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`)
- Credentials remain strictly in `/home/shari/tomato-ai-lab/.env.local` (mode `600`, keys: `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `TOMATO_APP_DB_PASSWORD`).
- Never copy real credentials into this repository or modify unrelated containers (`scaleforge-api`, `scholar_pg`, `autoops-app`).

## Setup & Migrations

```bash
cd /home/shari/tomato-ai-platform
npm install

# Run migrations using the owner/direct connection ONLY:
MIGRATION_DATABASE_URL="postgresql://tomato:<OWNER_PW>@127.0.0.1:55432/tomato_ai" npm run db:migrate

# Provision/update the restricted non-owner application role:
MIGRATION_DATABASE_URL="postgresql://tomato:<OWNER_PW>@127.0.0.1:55432/tomato_ai" \
TOMATO_APP_DB_PASSWORD="<APP_PW>" \
npm run db:provision-app-role
```

### Local Gateway Secrets (`apps/gateway/.dev.vars`)

```bash
cp apps/gateway/.dev.vars.example apps/gateway/.dev.vars
```

Populate `DATABASE_URL` (using `tomato_app`), `GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN` inside `.dev.vars` (ignored by Git). Keep `ENABLE_EVAL_ENDPOINTS=false` unless testing evaluator hooks.

## Common Commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Typechecks all 4 workspaces (`contracts`, `db`, `providers`, `gateway`) |
| `npm run test` | Unit & contract tests (mocked `fetch` & mock/in-memory repo; zero quota spent) |
| `npm run test:pg` | Real PostgreSQL 16 RLS & multi-tenant tests (requires `TEST_APP_DATABASE_URL`) |
| `npm run test:live` | Opt-in live authenticated gateway tests (requires `RUN_LIVE_PROVIDER_TESTS=true`, DB, and provider keys) |
| `npm run db:migrate` | Runs idempotent SQL migrations directly against PostgreSQL |
| `npm run db:provision-app-role` | Creates/updates restricted `tomato_app` role and minimal grants |
| `npm run dev:gateway` | Starts `wrangler dev --local` |
| `npm run check:gateway-bundle` | Runs `wrangler deploy --dry-run` (verifies `nodejs_compat` + `pg` Worker bundle) |

## Running Real PostgreSQL RLS Tests Locally

```bash
TEST_ADMIN_DATABASE_URL="postgresql://tomato:<OWNER_PW>@127.0.0.1:55432/tomato_ai" \
TEST_APP_DATABASE_URL="postgresql://tomato_app:<APP_PW>@127.0.0.1:55432/tomato_ai" \
npm run test:pg
```

## Running Opt-In Live Gateway Provider Tests Locally

```bash
RUN_LIVE_PROVIDER_TESTS=true \
DATABASE_URL="postgresql://tomato_app:<APP_PW>@127.0.0.1:55432/tomato_ai" \
GROQ_API_KEY=... \
CLOUDFLARE_ACCOUNT_ID=... \
CLOUDFLARE_API_TOKEN=... \
npm run test:live
```
