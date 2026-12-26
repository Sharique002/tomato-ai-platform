# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 07 — M6 Prompt Registry & Evaluation Engine**
> Adds tenant-isolated immutable prompt versioning (`0005_prompt_registry_evaluations.sql`), transactional zero-redeploy promotion, single-pass safe variable rendering, backward-compatible `prompt` invocation on `POST /v1/chat/completions`, evaluation datasets (`exact_normalized`, `contains`, `json_schema`), sequential 4-way A/B evaluation (`<= 5` cases, mock default, opt-in live mode), deterministic metrics, and full M1–M5.1 preservation.

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified & CI green (`51949758117`; Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested & CI green (`51953399352`) |
| **M3** | Team budgets, token limits and RPM limits | Locally verified & CI green (`51954620745`, `51955641700`) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`51957353698`; live embedding call optional/manual) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Complete & CI green (`1185cee` / `51961517854`; M5.1 `d5060c2` / `51980241490`) |
| **M6** | Prompt registry, datasets, evaluations and promotion | Implemented & locally verified (11/11 unit files, 82/82 tests; 7/7 PG16 RLS tests; CI verified on push) |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## Quickstart

```bash
npm ci
npm run typecheck
npm run test
npm run check:gateway-bundle
```

Note: GitHub Actions CI runs `typecheck` and unit/contract tests (`npm run test`); real PostgreSQL 16 integration tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`. See [DEVELOPMENT.md](DEVELOPMENT.md) and [docs/STATUS.md](docs/STATUS.md).
