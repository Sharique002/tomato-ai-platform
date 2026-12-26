# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive pending remote deployment).

> **Current Phase: Phase 09.2 — M8 Local Runtime & Demonstration Closure (All M1–M8 Milestones Complete)**
> Adds a zero-dependency Node.js 22 HTTP server entrypoint (`apps/refund-agent/server.mjs`, default `http://127.0.0.1:8788`) and `npm run dev:refund-agent` (using already-installed `esbuild`), while keeping `npm run demo:refund-agent` for the offline automated test/eval suite (`28/28` mocked/offline scenarios). Clearly distinguishes `gateway` mode (connects to local Tomato AI gateway at `http://127.0.0.1:8787`) from opt-in `offline_mock` mode (`[OFFLINE MOCK — not a real LLM response]`). Preserves M1–M8.1.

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
| **M8** | Refund-resolution reference agent (`apps/refund-agent`) | Complete & CI green (`eef23c4` / `52017921245`, `f662b1b` / `52018921972`); M8.2 local HTTP runtime (`127.0.0.1:8788`) verified |

## Quickstart

```bash
npm ci
npm run typecheck
npm run test
npm run demo:refund-agent
npm run dev:refund-agent   # starts local HTTP server on http://127.0.0.1:8788
npm run check:gateway-bundle
```

Note: GitHub Actions CI runs `typecheck` and unit/contract tests (`npm run test`); real PostgreSQL 16 integration tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`. See [ARCHITECTURE.md](ARCHITECTURE.md), [DEVELOPMENT.md](DEVELOPMENT.md), and [docs/STATUS.md](docs/STATUS.md).
