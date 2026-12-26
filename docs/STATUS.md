# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 03 / M2)
**Budget:** ₹0 local development only (no paid providers, plans, or infrastructure)

## M1 — Gateway, Provider Integration, Streaming, Tools & Team API Keys

**Status: LOCALLY VERIFIED** *(public Neon Free + Cloudflare Hyperdrive deployment pending)*

Evidence recorded prior to Phase 03:
- **35 unit/contract tests** passed (Vitest, mocked `fetch` / in-memory repo).
- **2 real PostgreSQL 16 integration tests** passed as restricted `tomato_app` role (`FORCE ROW LEVEL SECURITY`, pooled connection reuse isolation, hash-only storage, revocation).
- **2 live gateway provider tests** passed (`npm run test:live`: 2 passed, 0 failed, 0 skipped):
  - Groq (`openai/gpt-oss-20b`): normal response, SSE streaming, tool calling.
  - Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash`): normal response, SSE streaming, tool calling.

Pending remote deployment item (not claimed as deployed):
- Public Neon Free PostgreSQL + Cloudflare Hyperdrive creation and Worker deployment.

## M2 — Routing, Fallback, Retries, Circuit Breakers & Chaos

| Requirement | Status | Evidence |
|---|---|---|
| `cheapest` routing (configurable cost profile + missing-cost fallback order) | `TESTED` (mocked) | `resilience.test.ts`, `m2.gateway.test.ts` (no invented vendor rates) |
| `fastest` routing (isolate-local EWMA + deterministic cold-start) | `TESTED` (mocked) | `resilience.test.ts`, `m2.gateway.test.ts` |
| `best_quality` routing (explicit provisional ranking) | `TESTED` (mocked) | `resilience.test.ts`, `m2.gateway.test.ts` (pending M6 eval data) |
| `balanced` routing (documented `0.35/0.35/0.30` weights + tie-break) | `TESTED` (mocked) | `resilience.test.ts` |
| Explicit model preservation (`groq/...`, `cloudflare-workers-ai/...`, `openai/gpt-oss-20b`, `@cf/...`) | `TESTED` (mocked) | `gateway.contract.test.ts`, `m2.gateway.test.ts` |
| Bounded retries, jittered exponential backoff & `Retry-After` cap | `TESTED` (mocked) | `429`, `5xx`, timeout/network, permanent `401` skip, cancel during backoff |
| Automatic cross-provider fallback & all-providers-unavailable error | `TESTED` (mocked) | `resilience.test.ts`, `m2.gateway.test.ts` |
| Isolate-local circuit breaker (`CLOSED -> OPEN -> HALF_OPEN -> CLOSED`) | `TESTED` (mocked) | Threshold, skip open, probe success/fail/release, permanent/chaos exclusion |
| `X-Tomato-Chaos: fail-provider=<provider-name>` (both directions + invalid rejection) | `TESTED` (mocked) | `fail-provider=groq` & `fail-provider=cloudflare-workers-ai`; breaker & next request unaffected |
| SSE pre-first-event fallback vs no mid-stream provider switch | `TESTED` (mocked) | `resilience.test.ts`, `m2.gateway.test.ts` |
| Routing headers (`x-tomato-provider`, `model`, `routing-mode`, `routing-policy`, `fallback-count`, `retry-count`) | `TESTED` (mocked) | `m2.gateway.test.ts` |

**M2 Notes & Limitations:**
- Circuit breaker and EWMA latency tracker are **isolate-local** in-memory structures (not globally coordinated across Cloudflare Workers PoPs).
- Cost profiles default to empty (missing-cost deterministic fallback order) so zero fake pricing claims exist.
- Quality rankings are provisional configured rankings pending M6 prompt evaluation results.

## M3–M8 — Not Started

| Milestone | Scope | Status |
|---|---|---|
| **M3** | Team budgets, token limits and RPM limits | Not started |
| **M4** | Tenant-isolated semantic cache | Not started |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |
