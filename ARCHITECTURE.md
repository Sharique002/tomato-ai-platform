# Tomato AI — Architecture Overview

## Stack & Constraints (₹0 Budget)

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:** `groq` (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`, `chat_template_kwargs.enable_thinking=false`)
- **Database:** Local PostgreSQL 16 + `pgvector 1.0.0` (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) via restricted `tomato_app` role (`NOSUPERUSER`, `NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY`. Remote target: Neon Free (unpooled origin) + Cloudflare Hyperdrive (not yet deployed).

## Authoritative Milestone Map (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested |
| **M3** | Team budgets, token limits and RPM limits | Implemented & verified (mock + real local PG16 RLS/concurrency) |
| **M4** | Tenant-isolated semantic cache | Not started |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## M3 Budgets, Token Accounting & Rate Limits (`0002_budgets_usage_and_rate_limits.sql`)

### Schema Additions
- `teams.token_budget BIGINT NOT NULL DEFAULT 1000000 CHECK (token_budget >= 0)` (UTC calendar month budget).
- `api_keys.rpm_limit INTEGER NOT NULL DEFAULT 60 CHECK (rpm_limit > 0 AND rpm_limit <= 100000)` (existing keys backfilled from `teams.rpm_limit`).
- `api_key_rate_windows (team_id, api_key_id, window_start, request_count, updated_at)` — fixed 1-minute UTC windows per API key.
- `team_usage_periods (team_id, period_start, tokens_used, tokens_reserved, spend_inr, spend_reserved_inr, updated_at)` — UTC calendar month (`YYYY-MM-01`) aggregates and active reservations (`NUMERIC(14, 6)` INR precision).
- `usage_ledger` — one row per gateway request (`reserved` -> `completed` | `completed_usage_unavailable` | `failed` | `cancelled`). `input_tokens`, `output_tokens`, `total_tokens`, and `estimated_cost_inr` are `NULL` when upstream omits usage (`usage_available = FALSE`, enforced by CHECK constraint `status <> 'completed' OR usage_available = TRUE`). Cloudflare Neurons stay isolated in `provider_metering JSONB`, separate from OpenAI token usage.
- `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 5 tenant-owned tables (`teams`, `api_keys`, `api_key_rate_windows`, `team_usage_periods`, `usage_ledger`) using transaction-local `set_config('app.current_team_id', $1, true)`.

### Atomic Enforcement Flow on `POST /v1/chat/completions`
1. Authenticate Bearer `tmt_` API key (loads `key_rpm_limit`, `token_budget`, `budget_inr`, `routing_policy`, `default_provider`).
2. Parse `X-Tomato-Chaos` (if present), validate JSON & schema, load validated `PROVIDER_COST_PROFILES_JSON` + `USD_TO_INR_RATE`, build M2 candidate plan.
3. If `ENFORCE_INR_BUDGET="true"`, reject with `503 pricing_not_configured` whenever any candidate lacks a validated pricing profile or `USD_TO_INR_RATE` is missing (never silently treats unknown cost as ₹0).
4. **Per-key RPM:** atomic `INSERT ... ON CONFLICT (api_key_id, window_start) DO UPDATE ... WHERE request_count < $4`. Rejects exceeded requests with HTTP `429 rate_limit_exceeded` plus `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, and `retry-after`, before reserving budget or calling any upstream provider.
5. **Atomic Reservation:** locks `teams` row and `team_usage_periods` row (`FOR UPDATE`) inside the tenant transaction; checks `tokens_used + tokens_reserved + reserveTokens <= token_budget` and (when INR enforced/priced) `spend_inr + spend_reserved_inr + reserveCostInr <= budget_inr`. Reserving worst-case estimated cost across eligible fallback candidates prevents overspending during fallback. Rejects with `429 team_token_budget_exceeded` or `429 team_spend_budget_exceeded`.
6. **Reconciliation (`settleUsage`):** idempotently releases reservations (guarded by `status = 'reserved' FOR UPDATE`) and records only the single winning provider's usage and estimated INR cost (`cost_is_estimate = TRUE`). Retries and failed fallback attempts are never double-counted. Pre-commit failures and client cancellations release 100% of reserved tokens and INR.

### Streaming Usage Accounting
- `openOpenAiSseStream()` inspects JSON SSE chunks without altering the payload sent to clients, captures `usage` and `provider_metering` (`neurons` from body or `cf-ai-neurons`/`x-neurons` headers), and invokes `onStreamComplete` exactly once right before stream close (`[DONE]`, EOF, error, or cancel).
- Streams that omit final usage settle honestly as `completed_usage_unavailable` with `NULL` tokens/cost and `usage_available = FALSE` (releasing the reservation — noted as a known limitation when callers omit `stream_options.include_usage`).

### Pricing & Exchange Rate Assumptions
- Zero vendor prices or FX rates are hardcoded in source or `wrangler.toml`.
- Operators supply verified list rates via `PROVIDER_COST_PROFILES_JSON` (every entry requires `source` and `lastVerified`) and conversion rate via `USD_TO_INR_RATE`.
- Internal `estimated_cost_inr` chargebacks are explicitly flagged `cost_is_estimate = TRUE` and are **not** vendor invoices.
- Both M2 `cheapest`/`balanced` routing and M3 INR enforcement share this exact validated runtime config.

## Preserved M2 Notes
- Circuit breaker and EWMA latency tracker remain isolate-local in memory inside Cloudflare Workers (not globally coordinated across PoPs).
- Quality rankings remain provisional configured rankings until M6 evaluation data exists.
