# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 09 — M8 Refund-Resolution Reference Agent (All M1–M8 Milestones Complete Locally)**
> Adds `apps/refund-agent` (`@tomato-ai/refund-agent`), a standalone reference application demonstrating a 10-step customer refund-resolution workflow consuming the Tomato AI gateway exclusively over HTTP — with deterministic order/policy/eligibility/calculation tools, idempotent simulated refund drafts, strict human-approval gates, prompt-injection & model-override defenses, a zero-dependency local demo UI, and a 23-scenario offline evaluation dataset (`100%` pass rate with zero live inference).

## Milestone Roadmap (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Complete locally & CI green (`7e4bb5a` / `51949758117`; Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Complete & CI green (`843611a` / `51953399352`) |
| **M3 / M3.1** | Team budgets, token limits and RPM limits | Complete locally & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58` / `51957353698`; live embedding call optional/manual) |
| **M5 / M5.1** | PII redaction, blocked topics and JSON Schema guardrails | Complete & CI green (`1185cee` / `51961517854`, `d5060c2` / `51980241490`) |
| **M6 / M6.1** | Prompt registry, datasets, evaluations and promotion | Complete & CI green (`4f1ba10` / `51990003779`, `694a2e9` / `52010679562`) |
| **M7 / M7.1** | Tracing, metrics, dashboard, spend visibility, ACL & pricing-coverage hardening | Complete & CI green (`ffe6882` / `52012837143`, `8a0ade2` / `52014146622`, `e6c96b2` / `52016543044`) |
| **M8** | Refund-resolution reference agent (`apps/refund-agent`) | Implemented & locally verified (15/15 unit files, 95/95 tests; 23/23 offline eval; 9/9 PG16 tests; CI verified on push) |

## Quickstart

```bash
npm ci
npm run typecheck
npm run test
npm run demo:refund-agent
npm run check:gateway-bundle
```

Note: GitHub Actions CI runs `typecheck` and unit/contract tests (`npm run test`); real PostgreSQL 16 integration tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`. See [ARCHITECTURE.md](ARCHITECTURE.md), [DEVELOPMENT.md](DEVELOPMENT.md), and [docs/STATUS.md](docs/STATUS.md).
