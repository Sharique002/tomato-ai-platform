# Tomato AI — Architecture Overview

## Stack & Constraints (₹0 Budget)

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:** `groq` (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`, `chat_template_kwargs.enable_thinking=false`; embeddings `@cf/baai/bge-small-en-v1.5`, 384-d)
- **Database:** Local PostgreSQL 16 + `pgvector 1.0.0` (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) via restricted `tomato_app` role (`NOSUPERUSER`, `NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY`. Remote target: Neon Free (unpooled origin) + Cloudflare Hyperdrive (not yet deployed).

## Authoritative Milestone Map (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified & CI green (Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented, mock-tested & CI green |
| **M3** | Team budgets, token limits and RPM limits | Locally verified & CI green |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58`, run `51957353698`) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Implemented & locally verified (unit + PG16) |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## M5 Guardrails: PII Redaction, Blocked Topics & JSON Schema Validation

### Request Execution Order (`POST /v1/chat/completions`)
1. Authenticate Bearer `tmt_` API key and resolve trusted `TeamPolicy` (including `blockedTopics`).
2. Parse `X-Tomato-Chaos`, JSON body, and `ChatCompletionRequestSchema` (now supporting `response_format`).
3. Reject `stream: true` + `response_format.type = "json_schema"` (`400 unsupported_streaming_response_format`).
4. If `response_format.type = "json_schema"`, validate & compile locally (`400 invalid_json_schema` before any embedding, RPM, M3, or provider call).
5. **PII Redaction (`apps/gateway/src/guardrails/pii.ts`)**: non-mutating, deterministic local replacement across all forwarded text-bearing fields — `messages[].content`, `messages[].name`, `assistant.refusal`, JSON-aware `assistant.tool_calls[].function.arguments` (values only; raw fallback on malformed JSON; depth capped at `32`), `tools[].function.description`, schema descriptive keywords (`description`, `title`, `$comment`) inside `tools[].function.parameters` and `response_format.json_schema.schema`, `response_format.json_schema.description`, and `user` — in strict order: **emails** (`[REDACTED_EMAIL]`) → **Aadhaar** (`[REDACTED_AADHAAR]`, before phones to avoid overlap; preserves 12-digit `91[6-9]...` Indian phones) → **PAN** (`[REDACTED_PAN]`) → **Indian & international phones** (`[REDACTED_PHONE]`). Runs **before** schema compilation so repair prompts never carry unredacted descriptions. Excessively nested payloads fail closed with HTTP `400 invalid_guardrail_payload`.
6. **Blocked-Topic Enforcement (`apps/gateway/src/guardrails/blocked-topics.ts`)**: normalizes all forwarded text fields (including nested tool-call argument values/keys, refusal text, tool/parameter/schema descriptions, `name`, and `user`) and team `blockedTopics` (Unicode letters/digits, lowercase, padded spaces — zero dynamic `RegExp`), matching whole words and multiword phrases. Returns generic HTTP `403 permission_error / blocked_topic` before schema compilation, RPM, embeddings, M3 budget reservation, or inference.
7. Validate pricing/cache config, build M2 candidate plan from `sanitizedRequest`, consume per-key RPM.
8. **Cache Eligibility & Bypass (`apps/gateway/src/cache.ts`)**: bypasses semantic cache (and skips embedding calls!) whenever `piiResult.piiDetected`, `response_format !== undefined` (prevents returning unvalidated responses across schemas), `chaosDirective.active`, streaming, tool calls, multi-turn, `user`, or oversized prompts.
9. **M3 Budget Reservation (including repair capacity)**: for `json_schema` requests, reserves `gen1 + repair` tokens and worst-case INR upfront inside one atomic transaction.
10. Execute generation 1 via M2 resilience with `sanitizedRequest` (both Groq and Cloudflare adapters forward `response_format`).
11. If `json_schema` requested: parse strictly via `JSON.parse` and validate locally via `@cfworker/json-schema` (`Validator`, zero `eval`/`new Function`, zero remote fetch):
    - **Valid first attempt:** settle `ledgerId1` with gen 1 actuals (or gen-1-only estimate if usage unavailable), releasing the entire unused repair reservation (`x-tomato-repair-attempts: 0`, `x-tomato-schema-validated: true`).
    - **Invalid first attempt:** invoke atomic `settleAndReserveRepair()` (locks `teams`, settles gen 1 preserving its provider/model/metering, verifies remaining budget for repair, inserts `:repair` `usage_ledger` row — zero race window, zero DB migration). If budget is exhausted after gen 1, returns `429` without calling repair. Otherwise builds **exactly one** repair request from `sanitizedRequest` (with schema, sanitized truncated validation errors, and optional bounded PII-redacted snippet of failed output), runs it through M2 resilience, settles row 2, and re-validates. Still invalid → HTTP `502 response_schema_validation_failed` (never returns invalid output as success).
    - Response `usage` sums both generations only when both reported actual counts; otherwise omitted so partial counts are never misrepresented as totals (per-generation rows always live in `usage_ledger`).

### JSON Schema Limits & Unsupported Features
- Supported dialects: Draft `04`, `07`, `2019-09`, `2020-12` (via `@cfworker/json-schema`, no `eval` or remote fetch).
- Limits: max `32,768` UTF-8 bytes, depth `<= 16`, node count `<= 500`, regex `pattern` and `patternProperties` key length `<= 256`, quantifier bounds `<= 64`.
- **Static Regex Safety Policy (M5.1):** applied to both `pattern` and every key in `patternProperties` without executing untrusted patterns — rejects backreferences, lookarounds, large quantifier bounds (`> 64`), invalid syntax, nested quantifiers (`safe-regex2`), and ambiguous repeated alternations / high backtracking scores (`redos-detector`, `maxScore: 50`, `maxSteps: 2500`, `timeout: 200ms`, probing both direct and anchored forms; fails closed on analyzer error or timeout). Note: static analysis reduces ReDoS exposure sharply but is not a formal linear-time guarantee for arbitrary ECMAScript regexes.
- Rejected before provider calls: remote/non-local `$ref` (only local `#/...` pointers resolved inside the root schema are permitted), `$dynamicRef`, `$recursiveRef`, `$dynamicAnchor`, `$recursiveAnchor`, `$vocabulary`, remote `$id`/`id`, unsupported `$schema`, malformed core keywords, unsafe regexes, and `stream: true` with `json_schema`.

### Known M5 Limitations
- Deterministic regex PII redaction does not catch arbitrary free-text names/addresses (no ML/LLM NER is used at ₹0 cost).
- Because callers supply `system` messages over the API, all client-supplied message roles (`system`, `user`, `assistant`, `tool`) are scanned for `blocked_topics`; avoid echoing blocked keywords verbatim in client system prompts.
- Structured-output responses (`response_format`) bypass semantic caching conservatively until schema-aware caching is introduced.
- Streaming `response_format.type = "json_schema"` is rejected (`400`) rather than returned unvalidated.

## M4 Tenant-Isolated Semantic Cache (`0004_semantic_cache.sql`)
- Real Cloudflare Workers AI `@cf/baai/bge-small-en-v1.5` (384-d) embeddings via `/ai/v1/embeddings`; exact tenant-filtered cosine similarity search (`1 - (embedding <=> $3::vector)`), threshold `0.92`, TTL `300s`, no HNSW/IVFFlat.
- `semantic_cache_entries` and `semantic_cache_stats` enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` via `tomato_app`.
- Hits generate fresh `id`/`created`, omit `usage`, skip M3 reservation/charging, and do not update M2 breaker/EWMA latency.

## M3 Budgets, Token Accounting & Rate Limits (`0002` + `0003`)
- All 7 tenant tables enforce `ENABLE` + `FORCE ROW LEVEL SECURITY`.
- Zero vendor prices or FX rates are hardcoded; `ENFORCE_INR_BUDGET` is strict.
- Pre-request token estimation is conservative (`estimateRequestTokens`: UTF-8 bytes + framing overhead, omitted output limit defaults to `1024`, clamped to `128,000` input / `32,768` output).

## Preserved M2 Notes
- Circuit breaker and EWMA latency tracker remain isolate-local in memory inside Cloudflare Workers.
- Quality rankings remain provisional configured rankings until M6 evaluation data exists.
