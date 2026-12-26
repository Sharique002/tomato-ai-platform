# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq, Cloudflare Workers AI, and local PostgreSQL 16 + pgvector.

> **Current Phase: Phase 02A — Multi-Provider Chat Gateway (Mock-Verified in CI)**
> `POST /v1/chat/completions` is implemented for both `groq` (`openai/gpt-oss-20b`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`), including SSE streaming, tool calling, OpenAI-compatible usage/error envelopes, and provider-specific metering separation.
> **M1 is NOT complete yet:** per-team API-key authentication, persistent team provisioning, and live gateway-level end-to-end verification remain pending.

## Capabilities Matrix

| Capability | Status | Verification Level |
|---|---|---|
| Monorepo, strict TypeScript, CI | Implemented | Verified (`typecheck`, `test`, `dry-run`) |
| Shared OpenAI-compatible contracts (tools, streaming, usage, errors) | Implemented | Unit tested (Vitest) |
| Groq REST adapter (`openai/gpt-oss-20b`) | Implemented | Mocked unit/SSE tests (external API previously verified outside repo) |
| Cloudflare Workers AI REST adapter (`@cf/zai-org/glm-4.7-flash`) | Implemented | Mocked unit/SSE tests (external API previously verified outside repo) |
| `POST /v1/chat/completions` (non-stream + SSE + tool calls) | Implemented | Mocked contract tests (live opt-in script available) |
| `GET /api/eval/providers` (`ENABLE_EVAL_ENDPOINTS=true`) | Implemented | Contract tested (returns `404` when flag off) |
| Local PostgreSQL 16 + pgvector lab | Completed externally (Phase 00-B) | Preserved in `/home/shari/tomato-ai-lab` (`127.0.0.1:55432`) |
| `GET /v1/models`, `POST /v1/embeddings` | Not implemented | Honest `501` stubs |
| Team API-key auth & persistent team provisioning (M1 remaining) | Not implemented | Pending |
| Routing, fallback, chaos header, caching, billing, evals, admin UI | Not implemented | Pending |

See [docs/STATUS.md](docs/STATUS.md) for the detailed breakdown between **implemented**, **mock-tested**, and **live-verified** capabilities.

## Repository Structure

```text
.
├── .github/workflows/ci.yml      # GitHub Actions CI (typecheck + mocked tests)
├── apps/
│   └── gateway/                  # Hono Cloudflare Worker gateway (@tomato-ai/gateway)
├── docs/
│   └── STATUS.md                 # Implemented vs tested vs live-verified matrix
├── packages/
│   ├── contracts/                # Shared Zod v4 schemas & TS types (@tomato-ai/contracts)
│   └── providers/                # Groq & Cloudflare Workers AI adapters, SSE & normalizers
├── tests/
│   └── live/                     # Opt-in live provider smoke tests (excluded from CI)
├── .env.example                  # Redacted local env template (no secrets)
├── ARCHITECTURE.md               # Architecture, M1–M8 mapping & model-specific behavior
├── DEVELOPMENT.md                # Setup, local secrets, live testing & DB preservation
└── vitest.live.config.ts         # Dedicated config for opt-in live tests
```

## Quickstart

Requires Node.js `>=22.19.0` (`.node-version` pins `22`) and npm `>=10`.

```bash
npm install
npm run typecheck
npm run test
npm run check:gateway-bundle
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for `.dev.vars` configuration and running opt-in live provider smoke tests without spending quota automatically.
