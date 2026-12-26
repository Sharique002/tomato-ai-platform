# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash`), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 04 — M3 Budgets, Token Accounting & Rate Limits**
> Adds per-API-key fixed-window UTC RPM limits, monthly UTC team token budgets with atomic reservation/reconciliation, configurable INR rate-card accounting (no invented vendor prices), streaming usage capture, and a tenant-isolated `usage_ledger` protected by `FORCE ROW LEVEL SECURITY`.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (public Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested (Phase 03) |
| **M3** | Team budgets, token limits and RPM limits | Implemented & verified (mock + real local PG16 RLS/concurrency) |
| **M4** | Tenant-isolated semantic cache | Not started (Phase 00-B `pgvector` lab ready) |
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

See [DEVELOPMENT.md](DEVELOPMENT.md) for migrations (`0001`, `0002`), `tomato_app` role setup, `npm run test:pg`, and pricing env configuration. See [docs/STATUS.md](docs/STATUS.md) for M1–M3 evidence.
