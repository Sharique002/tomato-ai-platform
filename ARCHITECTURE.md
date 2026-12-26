# Tomato AI — Architecture Overview

## Purpose & Constraints

Tomato AI is an **OpenAI-compatible LLM gateway** designed to serve **40 product teams** on a **₹0 development budget**:

- **Edge runtime:** Cloudflare Workers + Hono (`apps/gateway`)
- **Language / runtime:** TypeScript + Node.js 22 for local tooling, tests, and CI
- **Active chat providers (Phase 02A):**
  - `groq` — `openai/gpt-oss-20b` via `https://api.groq.com/openai/v1/chat/completions`
  - `cloudflare-workers-ai` — `@cf/zai-org/glm-4.7-flash` via `https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1/chat/completions`
- **Local database lab:** PostgreSQL 16 + `pgvector 1.0.0` (provisioned and verified in `/home/shari/tomato-ai-lab`, container `tomato-ai-pgvector` on `127.0.0.1:55432`)

## Phase 02A Request Flow

```text
OpenAI-compatible HTTP client
  │
  ▼
apps/gateway (@tomato-ai/gateway)
  ├── x-request-id middleware (echoes safe caller ID or generates UUID)
  ├── GET  /health                  -> capability & status JSON
  ├── GET  /api/eval/providers      -> gated by ENABLE_EVAL_ENDPOINTS="true"
  ├── POST /v1/chat/completions
  │     1. Parse JSON & validate ChatCompletionRequestSchema
  │     2. Deterministic model resolution (apps/gateway/src/routing.ts)
  │        - groq/<model>                  -> groq
  │        - cloudflare-workers-ai/<model> -> cloudflare-workers-ai
  │        - openai/gpt-oss-20b            -> groq
  │        - @cf/...                       -> cloudflare-workers-ai
  │        - anything else                 -> 400 unsupported_model
  │     3. Dispatch to adapter (non-stream JSON or incremental SSE)
  │     4. Map ProviderAdapterError -> OpenAI error envelope + HTTP status
  ├── GET  /v1/models               -> 501 not_implemented_error
  └── POST /v1/embeddings           -> 501 not_implemented_error
  │
  ├──► packages/contracts (@tomato-ai/contracts)
  │      Zod v4 schemas: messages (system/user/assistant/tool), tool_calls,
  │      tool_choice, parallel_tool_calls, stream_options,
  │      max_completion_tokens/max_tokens normalization, chunks, usage, errors
  │
  └──► packages/providers (@tomato-ai/providers)
         ├── groq.ts                 (fetch adapter, GPT-OSS 20B defaults, SSE, errors)
         ├── cloudflare-workers-ai.ts (REST adapter, GLM-4.7-Flash defaults, Neurons, SSE)
         ├── normalize.ts            (OpenAI usage vs separate metering metadata)
         ├── sse.ts                  (pre-first-event peek + incremental pass-through)
         └── http.ts                 (timeout/AbortSignal + HTTP error normalization)
```

## Model-Specific Behavior & Limitations

| Provider ID | Default Model | Model-Specific Request Config | Token Field | Metering Metadata |
|---|---|---|---|---|
| `groq` | `openai/gpt-oss-20b` | `reasoning_effort: "low"`, `include_reasoning: false` (never sends `chat_template_kwargs`) | `max_completion_tokens` | Standard OpenAI `usage` + optional `*_tokens_details` |
| `cloudflare-workers-ai` | `@cf/zai-org/glm-4.7-flash` | `chat_template_kwargs: { enable_thinking: false }` (only for GLM-4.7-Flash; never imposed on Groq) | `max_tokens` | Standard OpenAI `usage` separated from `meta.metering.neurons` (body or `cf-ai-neurons`/`x-neurons` header) |

Edge cases handled explicitly:
- Missing upstream `usage` leaves `response.usage` omitted (never fabricated as zeros).
- Empty assistant content (`""`) and `null` content with `tool_calls` are preserved verbatim.
- Reasoning-only responses (`content: null`/`""` with non-empty `reasoning` or `reasoning_content`) do not crash and never inject reasoning text into `message.content`; `meta.reasoningPresent` and `meta.reasoningOnly` flag them cleanly.
- Streaming SSE peeks only until the first valid non-error event so upstream HTTP/SSE errors before the first content event return proper HTTP JSON error envelopes rather than a broken `200 OK` stream. Subsequent events forward incrementally; no full-response buffering occurs. Mid-stream errors emit a sanitized OpenAI error SSE event without `[DONE]`, and never silently fall back after partial output.
- Client cancellation aborts the upstream `AbortController` and cancels the upstream reader; timeouts clear timers cleanly and return `504 provider_timeout`.

## Mandatory Requirements M1–M8 Status

> **Transparency Notice:** The external project brief file defining the exact verbatim wording of M1–M8 is not stored inside this repository or conversation transcript. M1's acceptance gate below reflects the explicit Phase 02A prompt requirements; M2–M8 labels reflect the deferred capability areas named in the prompt and should be reconciled against the external brief before Phase 02B/03.

| ID | Module Scope | Current Status | Notes |
|---|---|---|---|
| **M1** | OpenAI-compatible gateway + multi-team auth & provisioning | **In Progress (NOT passed)** | Chat completions, SSE streaming, tool calling, and Groq/Cloudflare adapters are implemented & mock-tested in Phase 02A. Per-team API-key authentication, persistent team provisioning, and live gateway integration tests remain required before M1 passes. |
| **M2** | Intelligent routing, fallback & chaos testing *(inferred)* | **Not Implemented** | Provider IDs (`groq`, `cloudflare-workers-ai`) match the planned chaos-header contract via `GET /api/eval/providers` (feature-flagged). |
| **M3** | Rate limiting & per-team quotas *(inferred)* | **Not Implemented** | Deferred. |
| **M4** | Tenant-isolated semantic caching (`pgvector`) *(inferred)* | **Not Implemented** | Local PostgreSQL 16 + `pgvector 1.0.0` lab verified in Phase 00-B. |
| **M5** | Usage metering, Neurons tracking & billing/budgets *(inferred)* | **Not Implemented** | Phase 02A separates `meta.metering.neurons` from OpenAI `usage` as a clean prerequisite. |
| **M6** | Observability, audit logging & tracing *(inferred)* | **Not Implemented** | Request ID propagation (`x-request-id`) is in place as baseline. |
| **M7** | Prompt evaluation & quality benchmarks *(inferred)* | **Not Implemented** | Only gated `GET /api/eval/providers` exists. |
| **M8** | Admin dashboard & self-service controls *(inferred)* | **Not Implemented** | Deferred. |

## Security & Secrets Separation

- Upstream credentials (`GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) are injected via Worker bindings (`c.env`) or local `.dev.vars` (Git-ignored).
- Error messages redact Bearer tokens, `Authorization` headers, `gsk_*` keys, and configured secret strings before returning errors.
- No paid providers or automatic paid fallbacks exist; unsupported models return `400 unsupported_model`.
- Real local PostgreSQL credentials stay exclusively in `/home/shari/tomato-ai-lab/.env.local` (mode `600`).
