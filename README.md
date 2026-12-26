# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash`), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 03 — Intelligent Routing & Resilience (M2)**
> **M1** is **locally verified** (35 unit/contract tests, 2 PostgreSQL RLS integration tests, and 2 live gateway provider tests covering normal responses, SSE streaming, and tool calling). Public Neon/Hyperdrive deployment remains pending.
> **M2** adds policy-driven routing (`cheapest`, `fastest`, `best_quality`, `balanced`), bounded retries with exponential backoff + jitter + `Retry-After`, isolate-local provider circuit breakers, automatic cross-provider fallback, and `X-Tomato-Chaos: fail-provider=<provider-name>`.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (public Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested (Phase 03) |
| **M3** | Team budgets, token limits and RPM limits | Not started |
| **M4** | Tenant-isolated semantic cache | Not started (Phase 00-B `pgvector` lab ready) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

See [docs/STATUS.md](docs/STATUS.md) for detailed evidence and [ARCHITECTURE.md](ARCHITECTURE.md) for routing weights, circuit-breaker behavior, and limitations.

## Quickstart

Requires Node.js `>=22.19.0` (`.node-version` pins `22`) and npm `>=10`.

```bash
npm install
npm run typecheck
npm run test
npm run check:gateway-bundle
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for local PostgreSQL setup (`tomato-ai-pgvector` in `/home/shari/tomato-ai-lab`), `npm run test:pg`, and opt-in live tests (`npm run test:live`).
