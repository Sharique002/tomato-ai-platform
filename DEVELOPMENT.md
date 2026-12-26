# Development Guide

## Prerequisites

- **Node.js:** `22` (`>=22.19.0`; pinned in `.node-version`)
- **npm:** `>=10.0.0`
- **WSL2 / Ubuntu 24.04** (recommended on Windows 11)
- **Docker Engine** (for the Phase 00-B local PostgreSQL + pgvector lab)

## Local Database Preservation (Phase 00-B)

The local PostgreSQL 16 + `pgvector 1.0.0` environment lives separately in:

- Directory: `/home/shari/tomato-ai-lab`
- Container: `tomato-ai-pgvector` (`pgvector/pgvector:pg16`)
- Endpoint: `127.0.0.1:55432` (localhost only)
- Database / User: `tomato_ai` / `tomato`
- Persistent volume: `tomato_ai_pgdata`
- Real credential file: `/home/shari/tomato-ai-lab/.env.local` (mode `600`)

**Do not** copy `/home/shari/tomato-ai-lab/.env.local` into this repository and **do not** modify unrelated running containers (`scaleforge-api`, `scholar_pg`, `autoops-app`).

## Setup

```bash
cd /home/shari/tomato-ai-platform
npm install
```

### Local Gateway Secrets (`.dev.vars`)

To test the Worker locally against real providers, copy the template and fill in your free-tier credentials locally (`.dev.vars` is ignored by Git):

```bash
cp apps/gateway/.dev.vars.example apps/gateway/.dev.vars
```

Required variables:
- `GROQ_API_KEY` — Groq free-tier API key
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID
- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with Workers AI permission
- `ENABLE_EVAL_ENDPOINTS` — leave `false` unless explicitly testing `GET /api/eval/providers`

## Common Commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Runs `tsc --noEmit` across all workspaces |
| `npm run test` | Runs Vitest unit, SSE, and contract tests (mocked `fetch`; zero quota spent) |
| `npm run test:live` | Opt-in live smoke tests (`RUN_LIVE_PROVIDER_TESTS=true` required) |
| `npm run test:watch` | Runs Vitest in watch mode |
| `npm run dev:gateway` | Starts `wrangler dev --local` for `apps/gateway` |
| `npm run check:gateway-bundle` | Runs `wrangler deploy --dry-run` into `.wrangler/dry-run` (no deployment) |

## Opt-In Live Provider Smoke Tests

CI and `npm run test` **never** call live providers. To run a minimal manual smoke test locally against your own credentials:

```bash
RUN_LIVE_PROVIDER_TESTS=true \
GROQ_API_KEY=... \
CLOUDFLARE_ACCOUNT_ID=... \
CLOUDFLARE_API_TOKEN=... \
npm run test:live
```

Running without `RUN_LIVE_PROVIDER_TESTS=true` skips all live tests safely.

## Production Secrets Deployment (Later Phase)

When deploying to Cloudflare Workers, configure secrets via `wrangler secret put` — never place real keys in `wrangler.toml`:

- `wrangler secret put GROQ_API_KEY`
- `wrangler secret put CLOUDFLARE_ACCOUNT_ID`
- `wrangler secret put CLOUDFLARE_API_TOKEN`

## Security Checklist Before Committing

- Confirm `git status` contains no `.env`, `.env.local`, `.dev.vars`, keys, or `.wrangler/` output.
- Never paste database passwords, Groq keys, Cloudflare tokens, or `Authorization` headers into code, tests, docs, logs, or commits.
