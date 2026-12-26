# Development Guide

## Prerequisites

- **Node.js:** `22` (`>=22.19.0`; pinned in `.node-version`)
- **npm:** `>=10.0.0`
- **WSL2 / Ubuntu 24.04** (recommended on Windows 11)
- **Docker Engine** (only needed for the local PostgreSQL + pgvector lab)

## Local Database Preservation (Phase 00-B)

The local PostgreSQL 16 + `pgvector 1.0.0` environment is maintained separately in:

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

Optional local environment template files (never commit populated copies):

- Root: copy `.env.example` to `.env.local` only if needed for future scripts.
- Gateway: copy `apps/gateway/.dev.vars.example` to `apps/gateway/.dev.vars` when configuring Wrangler local secrets.

## Common Commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Runs `tsc --noEmit` across all workspaces |
| `npm run test` | Runs Vitest unit and API contract tests once |
| `npm run test:watch` | Runs Vitest in watch mode |
| `npm run dev:gateway` | Starts `wrangler dev --local` for `apps/gateway` |
| `npm run check:gateway-bundle` | Runs `wrangler deploy --dry-run` into `.wrangler/dry-run` (no deployment) |

## Verifying Foundation Health

Run the verification suite locally before committing:

```bash
npm run typecheck
npm run test
```

## Security Checklist Before Committing

- Confirm `git status` contains no `.env`, `.env.local`, `.dev.vars`, keys, or `.wrangler/` output.
- Never paste real database passwords, Groq API keys, or Cloudflare tokens into code, tests, docs, or commit messages.
- Keep `wrangler.toml` free of account IDs or secrets.
