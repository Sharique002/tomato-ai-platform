# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 05 — M4 Tenant-Isolated Semantic Cache**
> Adds real Cloudflare Workers AI `@cf/baai/bge-small-en-v1.5` (384-d) embeddings, migration `0004_semantic_cache.sql` (`semantic_cache_entries` + `semantic_cache_stats` with `FORCE ROW LEVEL SECURITY`), exact tenant-filtered cosine similarity search, basic privacy/eligibility bypasses, fail-open quota/error handling, `GET /api/cache/stats`, and zero M3/breaker charging on cache hits.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (public Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested (Phase 03) |
| **M3** | Team budgets, token limits and RPM limits | Implemented & verified (mock + real local PG16 RLS/concurrency) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58`, run `51957353698`; PG16 `pgvector` RLS + mocked embeddings; live embedding call optional/manual) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## Quickstart

```bash
npm install
npm run typecheck
npm run test
npm run check:gateway-bundle
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for migrations (`0001`–`0004`), `tomato_app` role setup, `npm run test:pg`, pricing env configuration, and semantic cache settings. See [docs/STATUS.md](docs/STATUS.md) for M1–M4 evidence.
