# Tomato AI Platform

OpenAI-compatible LLM gateway foundation for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq, Cloudflare Workers AI, and local PostgreSQL 16 + pgvector.

> **Project Status: Foundation Skeleton (`v0.1.0`)**
> This repository intentionally provides the clean, testable engineering foundation only. Upstream LLM execution, database connectivity, authentication, tenant enforcement, rate limiting, routing/fallback, semantic caching, and usage metering are **not implemented yet**.

## Implementation Status

| Component | Status | Notes |
|---|---|---|
| Monorepo & npm workspaces | Implemented | `apps/gateway`, `packages/contracts`, `packages/providers` |
| Strict TypeScript configuration | Implemented | `tsconfig.base.json` + per-workspace `tsc --noEmit` |
| Shared OpenAI-compatible schemas | Implemented | Zod v4 schemas and TS types in `@tomato-ai/contracts` |
| Provider adapter interfaces & registry | Implemented (skeletons only) | `Groq` and `Cloudflare Workers AI` throw `NotImplementedProviderError` on execution |
| Hono Cloudflare Worker gateway | Implemented (skeleton only) | `GET /`, `GET /health`, `x-request-id`, OpenAI error envelope; `/v1/*` return `501` |
| Unit & API contract tests | Implemented | Vitest suite across all three workspaces |
| GitHub Actions CI | Implemented | Runs `npm ci`, `npm run typecheck`, `npm run test` on Node.js 22 |
| Local PostgreSQL 16 + pgvector lab | Completed externally (Phase 00-B) | Preserved in `/home/shari/tomato-ai-lab` (`tomato-ai-pgvector` on `127.0.0.1:55432`) |
| Team auth / API keys / RLS | Not implemented | Planned |
| Rate limiting & quotas | Not implemented | Planned |
| Routing, retries & fallback | Not implemented | Planned |
| Groq HTTP client | Not implemented | Planned |
| Cloudflare Workers AI invocation | Not implemented | Planned |
| Semantic caching (pgvector) | Not implemented | Planned |
| Usage metering & observability | Not implemented | Planned |

## Repository Structure

```text
.
├── .github/workflows/ci.yml      # GitHub Actions CI (typecheck + tests)
├── apps/
│   └── gateway/                  # Hono Cloudflare Worker skeleton (@tomato-ai/gateway)
├── packages/
│   ├── contracts/                # Shared Zod schemas & TS types (@tomato-ai/contracts)
│   └── providers/                # Provider adapter interfaces & registry (@tomato-ai/providers)
├── .env.example                  # Redacted local env template (no secrets)
├── ARCHITECTURE.md               # Architecture boundaries & phase-by-phase extension points
├── DEVELOPMENT.md                # Local setup, commands, and database preservation notes
├── package.json                  # Root npm workspaces manifest
├── tsconfig.base.json            # Shared strict TypeScript compiler options
└── vitest.config.ts              # Shared Vitest configuration
```

## Quickstart

Requires Node.js `>=22.19.0` (`.node-version` pins `22`) and npm `>=10`.

```bash
npm install
npm run typecheck
npm run test
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for local Worker execution and database lab details, and [ARCHITECTURE.md](ARCHITECTURE.md) for system boundaries and deferred modules.

## Cost & Security Rules

- ₹0 local development budget — no paid dependencies or paid cloud services.
- Never commit `.env`, `.env.local`, `.dev.vars`, database credentials, or provider API keys.
- Preserve `/home/shari/tomato-ai-lab` (Phase 00-B PostgreSQL 16 + pgvector environment) intact.
