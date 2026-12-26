# Tomato AI — Architecture Overview

## Purpose & Constraints

Tomato AI is an **OpenAI-compatible LLM gateway** designed to serve **40 product teams** on a **₹0 development budget**:

- **Edge runtime:** Cloudflare Workers + Hono (`apps/gateway`)
- **Language / runtime:** TypeScript + Node.js 22 for local tooling, tests, and CI
- **Target upstream providers:** Groq and Cloudflare Workers AI
- **Local database infrastructure:** PostgreSQL 16 + `pgvector 1.0.0` (already provisioned and verified in `/home/shari/tomato-ai-lab`, container `tomato-ai-pgvector` on `127.0.0.1:55432`)

## Current Foundation Boundaries

```text
Caller (OpenAI-compatible HTTP client)
  │
  ▼
apps/gateway (@tomato-ai/gateway)
  ├── x-request-id middleware (implemented)
  ├── GET / & GET /health (implemented)
  ├── POST /v1/chat/completions (validates schema; returns 501)
  ├── POST /v1/embeddings       (validates schema; returns 501)
  ├── GET  /v1/models           (returns 501)
  └── 404 / 500 handlers        (OpenAI error envelope)
  │
  ├──► packages/contracts (@tomato-ai/contracts)
  │      Zod v4 schemas & TS types (common, providers, chat, embeddings, models)
  │
  └──► packages/providers (@tomato-ai/providers)
         ProviderRegistry + LlmProviderAdapter / EmbeddingProviderAdapter interfaces
         ├── groq adapter skeleton                  (throws NotImplementedProviderError)
         └── cloudflare-workers-ai adapter skeleton (throws NotImplementedProviderError)
```

## Key Architecture Decisions

1. **Zero-cost open-source stack:** Only MIT/free packages (`hono`, `zod`, `typescript`, `vitest`, `@cloudflare/workers-types`, `wrangler`).
2. **Runtime-agnostic shared packages:** `@tomato-ai/contracts` and `@tomato-ai/providers` avoid Node-only and Cloudflare-only globals so they run cleanly in Workers, Node.js 22, and unit tests. `WorkersAiBinding` is typed as a minimal structural interface (`run(model, input)`).
3. **Strict contract-first validation:** Gateway routes validate JSON syntax and request schemas via `@tomato-ai/contracts` before dispatching to unimplemented stubs or future provider adapters.
4. **Honest failure modes:** Unimplemented routes return HTTP `501` (`not_implemented_error`), and unimplemented adapter methods throw `NotImplementedProviderError` (`501`). Nothing fabricates completions, embeddings, or provider health.
5. **OpenAI-compatible error envelope:** All error responses follow `{ error: { message, type, param, code } }` and echo `x-request-id`.
6. **Tenant-aware contracts from day one:** `TenantContext` (`teamId`, `requestId`, optional `apiKeyId`) is part of `ProviderRequestContext` so future routing, caching, and metering remain strictly scoped per team.
7. **Secrets separation:** Real local database credentials remain exclusively in `/home/shari/tomato-ai-lab/.env.local` (mode `600`) and are never copied into this repository.

## Deferred Modules & Extension Points

> **Note:** The complete numbered specification of all "eight mandatory modules" was not included in the conversation context used to initialize this repository. Confirm that authoritative list before starting Phase 02 implementation.

Typical gateway modules intentionally **not implemented yet** include:

1. Team authentication & hashed API key verification (resolving `TenantContext`).
2. Database integration & PostgreSQL Row-Level Security (RLS) with a dedicated non-superuser role.
3. Per-team rate limiting, concurrency limits, and token quotas.
4. Groq HTTP adapter implementation (including timeout, retries, and SSE streaming).
5. Cloudflare Workers AI binding adapter (chat + embeddings).
6. Provider routing, circuit breaking, and fallback policies.
7. Tenant-isolated semantic caching backed by PostgreSQL 16 + `pgvector`.
8. Usage metering, structured audit logging, and operational observability.

## Model Defaults Notice

Default model identifiers inside `packages/providers/src/groq.ts` and `packages/providers/src/cloudflare-workers-ai.ts` are configuration placeholders only. Confirm current free-tier model availability before wiring live upstream calls.
