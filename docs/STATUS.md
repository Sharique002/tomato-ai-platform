# Tomato AI — Capability & Verification Status

**Last Updated:** 2026-12-26 (Phase 02A)
**Budget:** ₹0 local development only
**M1 Gate Status:** **NOT PASSED** (requires per-team API-key authentication, persistent team provisioning, and live gateway integration verification of streaming + tool calling)

## Legend

- **Implemented:** Production-path code exists in this repository.
- **Mock-Tested:** Covered by automated Vitest tests with mocked `fetch` (zero inference quota spent).
- **Live-Verified (External):** Previously verified outside this repository by the project owner.
- **Live-Verified (Gateway):** Verified end-to-end through `apps/gateway` against real upstream providers.

## Status Table

| Capability | Implemented | Mock-Tested | Live-Verified (External) | Live-Verified (Gateway) | Notes |
|---|---|---|---|---|---|
| Monorepo, TS strict, CI | Yes | N/A | N/A | N/A | `npm ci`, `typecheck`, `test` in `.github/workflows/ci.yml` |
| Phase 00-B PostgreSQL 16 + `pgvector 1.0.0` lab | External (`/home/shari/tomato-ai-lab`) | N/A | Yes | N/A | Container `tomato-ai-pgvector` on `127.0.0.1:55432` |
| OpenAI-compatible Zod contracts (messages, tools, usage, errors, chunks) | Yes | Yes | N/A | N/A | `@tomato-ai/contracts` |
| Groq adapter (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) | Yes | Yes | Yes (per Phase 02A brief) | No | Run `npm run test:live` with `RUN_LIVE_PROVIDER_TESTS=true` |
| Cloudflare Workers AI REST adapter (`@cf/zai-org/glm-4.7-flash`, `enable_thinking=false`) | Yes | Yes | Yes (per Phase 02A brief) | No | Separates `meta.metering.neurons` from OpenAI `usage` |
| `POST /v1/chat/completions` (non-streaming) | Yes | Yes | N/A | No | Deterministic model resolution; no fallback |
| `POST /v1/chat/completions` (SSE streaming) | Yes | Yes | N/A | No | Incremental pass-through, `[DONE]`, pre-event error handling, abort propagation |
| `POST /v1/chat/completions` (function / tool calling) | Yes | Yes | N/A | No | Preserves `tool_calls`, `tool_call_id`, `tool_choice`, `parallel_tool_calls` |
| `GET /api/eval/providers` | Yes | Yes | N/A | N/A | Disabled unless `ENABLE_EVAL_ENDPOINTS=true`; returns `["groq","cloudflare-workers-ai"]` |
| `GET /v1/models` | No (`501`) | Yes | No | No | Deferred |
| `POST /v1/embeddings` | No (`501`) | Yes | No | No | Deferred |
| Per-team API-key auth & persistent team provisioning | No | No | No | No | Next milestone to complete M1 |
| Routing, fallback, chaos header handling | No | No | No | No | Deferred |
| Rate limiting, quotas, billing/budgets | No | No | No | No | Deferred |
| Semantic caching (`pgvector`) | No | No | No | No | Deferred |
| Prompt evaluation & admin dashboard | No | No | No | No | Deferred |
