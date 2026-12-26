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
6. **Reconciliation (`settleUsage`, hardened in Migration `0003_estimated_usage_accounting.sql`):**
   - Idempotent (`SELECT ... FROM usage_ledger WHERE id = $1 FOR UPDATE`; ignores duplicate settlement once `status <> 'reserved'`).
   - `completed` (`accounting_source = 'provider_reported'`): adds actual provider-reported tokens/INR to `tokens_used` / `spend_inr`, explicitly recording any excess over reservation in `overage_tokens` and `overage_cost_inr`.
   - `completed_usage_unavailable` (`accounting_source = 'reservation_estimate'`): leaves actual `input_tokens`, `output_tokens`, `total_tokens`, and `estimated_cost_inr` as `NULL` (`usage_available = FALSE`, enforced by DB CHECK constraint), and converts the reservation into separately tracked `estimated_tokens_used` / `estimated_spend_inr` (`estimated_tokens`, `estimated_usage_cost_inr` on `usage_ledger`). Monthly budget checks enforce `tokens_used + estimated_tokens_used + tokens_reserved` and `spend_inr + estimated_spend_inr + spend_reserved_inr` so unavailable usage cannot bypass quotas.
   - `failed` / `cancelled` (`accounting_source = 'released'`): releases 100% of reserved tokens and INR with no usage charged.
7. **Strict `ENFORCE_INR_BUDGET` separation:** `enforceInr` depends strictly on `ENFORCE_INR_BUDGET === "true"` (never implicitly turned on by the presence of pricing profiles). When `false`, valid `PROVIDER_COST_PROFILES_JSON` + `USD_TO_INR_RATE` still feed M2 `cheapest`/`balanced` routing and optional ledger estimates without blocking requests for INR exhaustion.
8. **Conservative bounded pre-request estimator (`estimateRequestTokens`):** Uses UTF-8 byte length (~4 bytes/token) plus chat framing overhead (`4` tokens/message + `3`), defaults omitted completion limits to `1024` tokens, and clamps to `128,000` input / `32,768` output. This is a conservative heuristic, not exact vendor tokenization.

### Streaming Usage Accounting
- `openOpenAiSseStream()` inspects JSON SSE chunks without altering the payload sent to clients, captures `usage` and `provider_metering` (`neurons` from body or `cf-ai-neurons`/`x-neurons` headers), and invokes `onStreamComplete` exactly once right before stream close (`[DONE]`, EOF, error, or cancel).
- Streams or non-streaming calls that omit final usage settle honestly as `completed_usage_unavailable` with `NULL` actual token/cost fields, `usage_available = FALSE`, and `accounting_source = 'reservation_estimate'`, converting the reservation into `estimated_tokens_used` / `estimated_spend_inr` so quotas remain enforceable.

### Pricing & Exchange Rate Assumptions
- Zero vendor prices or FX rates are hardcoded in source or `wrangler.toml`.
- Operators supply verified list rates via `PROVIDER_COST_PROFILES_JSON` (every entry requires `source` and `lastVerified`) and conversion rate via `USD_TO_INR_RATE`.
- Internal `estimated_cost_inr` chargebacks are explicitly flagged `cost_is_estimate = TRUE` and are **not** vendor invoices.
- Both M2 `cheapest`/`balanced` routing and M3 INR enforcement share this exact validated runtime config.

## Preserved M2 Notes
- Circuit breaker and EWMA latency tracker remain isolate-local in memory inside Cloudflare Workers (not globally coordinated across PoPs).
- Quality rankings remain provisional configured rankings until M6 evaluation data exists.
