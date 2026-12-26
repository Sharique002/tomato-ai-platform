# Tomato AI — Architecture Overview

## Purpose & Constraints

Tomato AI is an **OpenAI-compatible LLM gateway** for **40 product teams** operating under a **₹0 development budget**:

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:**
  - `groq` — `openai/gpt-oss-20b` (`reasoning_effort: "low"`, `include_reasoning: false`, `max_completion_tokens`)
  - `cloudflare-workers-ai` — `@cf/zai-org/glm-4.7-flash` (`chat_template_kwargs: { enable_thinking: false }`, `max_tokens`, Neuron metering separated into `meta.metering.neurons`)
- **Database:** Local PostgreSQL 16 + `pgvector 1.0.0` (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) with restricted `tomato_app` role and `FORCE ROW LEVEL SECURITY`. Remote target: Neon Free PostgreSQL (unpooled host) + Cloudflare Hyperdrive (not deployed yet).

## Authoritative Milestone Map (M1–M8)

| Milestone | Actual Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested (Phase 03) |
| **M3** | Team budgets, token limits and RPM limits | Not started |
| **M4** | Tenant-isolated semantic cache | Not started |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## Phase 03 (M2) Routing & Resilience Engine (`packages/providers/src/resilience/`)

### Explicit vs Policy-Driven Resolution (`apps/gateway/src/routing.ts`)
- **Explicit models** (`groq/<model>`, `cloudflare-workers-ai/<model>`, `openai/gpt-oss-20b`, `@cf/...`): single candidate — never silently switches model or provider.
- **Policy-driven requests** (`model: "auto"` or any unrecognized alias): ranks both eligible providers (`groq` with `openai/gpt-oss-20b`, `cloudflare-workers-ai` with `@cf/zai-org/glm-4.7-flash`) using the authenticated team's stored `routingPolicy`:
  - **`cheapest`**: estimates `(inputTokens * inputCostPerMillionUsd + outputTokens * outputCostPerMillionUsd) / 1_000_000` using configurable `ProviderCostProfile` metadata (kept separate from real billing). **No financial rates are invented by default**; when cost profiles are missing for any candidate, it preserves the team's `defaultProvider` first and then follows the deterministic fallback order `["groq", "cloudflare-workers-ai"]`.
  - **`fastest`**: uses an isolate-local EWMA latency estimator (`alpha = 0.3` default) updated strictly from successful upstream responses (never from failed, cancelled, or chaos calls). On cold start (when EWMA samples are missing), it preserves the team's `defaultProvider` first and then follows `["groq", "cloudflare-workers-ai"]`.
  - **`best_quality`**: uses configurable provisional rankings (`groq`: rank `2`, `cloudflare-workers-ai`: rank `1`) explicitly labeled `provisional_configured_ranking` — **not** measured benchmark results — until M6 evaluation data exists.
  - **`balanced`**: weighted sum of normalized `[0, 1]` scores (`cost: 0.35`, `latency: 0.35`, `quality: 0.30`). Missing cost or latency metadata contributes a neutral `0.5` rather than fabricated numbers. Deterministic tie-breaker prefers `teamPolicy.defaultProvider`, then `["groq", "cloudflare-workers-ai"]`.

### Retries, Backoff & Fallback (`retry.ts`)
- Retries **only transient failures**: HTTP `429`, `5xx` (`502`/`503`), timeouts (`504`), network errors, and empty streams.
- **Never retries** permanent failures (`400`/`422`, `401`/`403`, `404`, `503 provider_not_configured`, `499 client_cancelled`, `501`, or `chaos_injected_failure`).
- Defaults: `maxAttempts: 2`, `baseDelayMs: 150`, `maxDelayMs: 2000`, `jitterRatio: 0.2`, `maxRetryAfterMs: 5000` (honors numeric `Retry-After` capped at `5000ms`).
- `client_cancelled` and `provider_invalid_request` stop fallback immediately; exhausted transient failures, `provider_auth_error`, `provider_not_configured`, open breakers, and chaos injections advance to the next eligible candidate on policy-driven requests.
- Clock/sleeper/random are injectable for deterministic mocked tests.

### Provider Circuit Breaker (`circuit-breaker.ts`)
- States: `CLOSED` -> `OPEN` (after `failureThreshold` consecutive eligible failures, default `3`) -> `HALF_OPEN` (after `cooldownMs`, default `30000ms`, allowing `1` recovery probe) -> `CLOSED` on probe success or back to `OPEN` on probe failure.
- Eligible breaker failures: `429`, `502`/`503` upstream errors, `504` timeouts, network failures. Ignored: chaos-injected failures, client cancellations, permanent `400`/`401`/`403`/`404`, and `provider_not_configured`.
- If a `HALF_OPEN` probe exits without a genuine result (e.g., cancellation or chaos), `releaseProbeWithoutResult()` frees the probe slot so the breaker cannot stall.
- **Deployment limitation:** This in-memory breaker (and EWMA latency tracker) is **isolate-local** inside Cloudflare Workers — it is not globally coordinated across edge PoPs. No paid distributed store or DB migration is added in Phase 03.

### Exact Chaos Header (`chaos.ts`)
- Header: `X-Tomato-Chaos: fail-provider=<provider-name>`
- Accepted names match `GET /api/eval/providers` exactly: `groq`, `cloudflare-workers-ai`. Any empty, malformed, or unknown provider returns `400 invalid_chaos_header`.
- Request-scoped only: never contacts the real provider, never increments circuit-breaker failures, never updates EWMA latency, never affects subsequent requests.

### Streaming Semantics (`sse.ts` + `retry.ts`)
- Pre-first-event HTTP or SSE error triggers bounded retry/fallback cleanly before any bytes commit to the client.
- Once the first valid SSE event commits, **no provider switch or replay occurs**. Mid-stream errors emit a sanitized OpenAI error SSE event and close cleanly without `[DONE]`.

### Diagnostic Response Headers
- `x-request-id`
- `x-tomato-provider` (actual provider that served the response)
- `x-tomato-model` (actual model that served the response)
- `x-tomato-routing-mode` (`explicit` | `team_policy`)
- `x-tomato-routing-policy` (`cheapest` | `fastest` | `best_quality` | `balanced` for policy-driven requests)
- `x-tomato-fallback-count`
- `x-tomato-retry-count`

## Database & RLS (Preserved from Phase 02B)

- Migration `0001_teams_and_api_keys.sql` with `teams`, `api_keys`, `schema_migrations`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, restricted `tomato_app` role (`NOSUPERUSER`, `NOBYPASSRLS`), transaction-local `set_config('app.current_team_id', $1, true)`, and narrowly scoped `SECURITY DEFINER` helpers (`app_authenticate_api_key`, `app_provision_team_with_key`).
- Hyperdrive target: `node-postgres` (`pg@8.23.1`) over TCP with `nodejs_compat` and Neon's unpooled origin host; local Wrangler overrides stay in untracked `.dev.vars`.
