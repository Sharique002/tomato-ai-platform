# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 06 — M5 PII Redaction, Blocked Topics & JSON Schema Guardrails**
> Adds deterministic PII redaction (`[REDACTED_EMAIL]`, `[REDACTED_AADHAAR]`, `[REDACTED_PAN]`, `[REDACTED_PHONE]`), safe team-scoped `blocked_topics` enforcement (`403 blocked_topic` before embeddings/M3/providers), local Workers-compatible JSON Schema validation (`@cfworker/json-schema`, no `eval`/remote refs), at-most-one schema repair with atomic M3 two-generation accounting, and conservative cache bypass for PII and `response_format` requests.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified & CI green (`51949758117`; Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested & CI green (`51953399352`) |
| **M3** | Team budgets, token limits and RPM limits | Locally verified & CI green (`51954620745`, `51955641700`) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`51957353698`; live embedding call optional/manual) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Complete & CI green (`1185cee`, run `51961517854`); **M5.1** nested PII/topics & regex hardening added |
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

Note: GitHub Actions runs `typecheck` and unit/contract tests (`npm run test`); PostgreSQL 16 integration tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`. See [DEVELOPMENT.md](DEVELOPMENT.md) and [docs/STATUS.md](docs/STATUS.md).
