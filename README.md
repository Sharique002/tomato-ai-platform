# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 08 — M7 Observability, Distributed Tracing, Dashboard & Spend Visibility**
> Adds tenant-isolated distributed request tracing (`0006_observability_tracing.sql`), bounded sanitized trace events (`<= 50` events/trace, `<= 1024 B` metadata), non-blocking async persistence (`executionCtx.waitUntil` + injectable test scheduler), streaming TTFD instrumentation, SQL-side `PERCENTILE_CONT` P50/P95 metrics, authoritative spend visibility (`teams` + `team_usage_periods` + `usage_ledger`), separate constant-time `TOMATO_ADMIN_API_KEY`-gated platform-admin APIs, retention pruning (`scripts/db-prune-traces.mjs`), and a self-contained zero-dependency dashboard at `GET /dashboard` — preserving M1–M6.1.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified & CI green (`7e4bb5a` / `51949758117`; Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested & CI green (`843611a` / `51953399352`) |
| **M3** | Team budgets, token limits and RPM limits | Locally verified & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58` / `51957353698`; live embedding call optional/manual) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Complete & CI green (`1185cee` / `51961517854`; M5.1 `d5060c2` / `51980241490`) |
| **M6** | Prompt registry, datasets, evaluations and promotion | Complete & CI green (`4f1ba10` / `51990003779`; M6.1 `694a2e9` / `52010679562`) |
| **M7** | Tracing, metrics, dashboard and spend visibility | Implemented & locally verified (13/13 unit files, 89/89 tests; 8/8 PG16 tests; bundle `1712.48 KiB / gzip: 300.07 KiB`) |
| **M8** | Refund-resolution reference agent | Not started |

## Quickstart

```bash
npm ci
npm run typecheck
npm run test
npm run check:gateway-bundle
```

Note: GitHub Actions CI runs `typecheck` and unit/contract tests (`npm run test`); real PostgreSQL 16 integration tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`. See [DEVELOPMENT.md](DEVELOPMENT.md) and [docs/STATUS.md](docs/STATUS.md).
