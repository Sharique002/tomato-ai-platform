# Tomato AI — Architecture Overview

## Stack & Constraints (₹0 Budget)

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:** `groq` (`openai/gpt-oss-20b`, `reasoning_effort=low`, `include_reasoning=false`) and `cloudflare-workers-ai` (`@cf/zai-org/glm-4.7-flash`, `chat_template_kwargs.enable_thinking=false`; embeddings `@cf/baai/bge-small-en-v1.5`, 384-d)
- **Database:** Local PostgreSQL 16 + `pgvector 1.0.0` (`/home/shari/tomato-ai-lab`, `127.0.0.1:55432`) via restricted `tomato_app` role (`NOSUPERUSER`, `NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY`. Remote target: Neon Free (unpooled origin) + Cloudflare Hyperdrive (not yet deployed).

## Authoritative Milestone Map (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Gateway, provider integration, streaming, tools and team API keys | Locally verified (Neon/Hyperdrive pending) |
| **M2** | Routing, fallback, retries, circuit breakers and chaos | Implemented & mock-tested |
| **M3** | Team budgets, token limits and RPM limits | Implemented & verified (mock + real local PG16 RLS/concurrency) |
| **M4** | Tenant-isolated semantic cache | Complete locally & CI green (`38d0a58`, run `51957353698`; PG16 `pgvector` RLS + mocked embeddings) |
| **M5** | PII redaction, blocked topics and JSON Schema guardrails | Not started |
| **M6** | Prompt registry, datasets, evaluations and promotion | Not started |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## M4 Tenant-Isolated Semantic Cache (`0004_semantic_cache.sql`)

### Embeddings (`@tomato-ai/providers`)
- Real Cloudflare Workers AI REST call: `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/embeddings` with `@cf/baai/bge-small-en-v1.5` (384 dimensions).
- Validates response shape (`EmbeddingResponseSchema`), exact vector dimension (`384`), finite numeric values, and non-zero L2 norm; propagates timeout/`AbortSignal`, secret-redacted error normalization, and Neuron metering metadata.
- Never generates synthetic or random fallback vectors. Any embedding error (missing credentials, timeout, HTTP `429` free-quota exhaustion, `5xx`, invalid vector) records `embedding_errors` and **fails open** to normal M3 budget + M2 routing.
- `POST /v1/embeddings` remains `501 not implemented`; the adapter is used internally by the gateway cache.

### Schema & Isolation
- `semantic_cache_entries`: `id`, `team_id`, `context_fingerprint` (SHA-256), `query_hash` (SHA-256), `embedding vector(384)`, `cached_response JSONB` (sanitized without `id`, `created`, `usage`, or raw prompts), `provider`, `model`, `expires_at`, `created_at`, `last_hit_at`, `hit_count`. Unique constraint on `(team_id, context_fingerprint, query_hash)`.
- `semantic_cache_stats`: per-team `hits`, `misses`, `writes`, `bypasses`, `embedding_errors`, `updated_at`.
- **Both tables enforce `ENABLE` + `FORCE ROW LEVEL SECURITY`** scoped to `app.current_team_id` via `withTenantTransaction()`, plus explicit `WHERE team_id = $1` filters. `tomato_app` retains `NOSUPERUSER` and `NOBYPASSRLS`.
- Uses **exact tenant-filtered cosine similarity search** (`1 - (embedding <=> $3::vector)`) with B-tree lookup/expiry indexes `(team_id, context_fingerprint, expires_at DESC)` and `(expires_at)`. No HNSW or IVFFlat ANN index is added yet, avoiding tenant-filter recall degradation and premature complexity.

### Configuration & Eligibility
- Environment variables (validated at runtime; invalid values return `503 invalid_cache_config` before consuming RPM):
  - `SEMANTIC_CACHE_ENABLED` (`"true"` / `"false"`, default `"true"`)
  - `SEMANTIC_CACHE_SIMILARITY_THRESHOLD` (finite number in `[0.5, 1]`, default `0.92`)
  - `SEMANTIC_CACHE_TTL_SECONDS` (integer in `[1, 86400]`, default `300`)
- Cache **bypasses** streaming, tool calls / `tool_choice` / `parallel_tool_calls`, multi-turn messages, `user` personalization, multiple system messages, message `name`, blank prompts, prompts `> 8192` UTF-8 bytes, obvious PII patterns (email, phone, Aadhaar, PAN), and `X-Tomato-Chaos` requests.
- Raw user prompts are never persisted. Context fingerprinting hashes canonical JSON over cache schema version (`v1`), embedding model/dimensions, system prompt, requested model, routing mode/policy, candidate provider/model plan, sampling parameters, token limit, and stop sequences.
- Basic regex PII bypass is a cache-safety guard only and **does not replace M5 PII redaction / blocked-topic guardrails**.

### Gateway Integration & Accounting Guarantees
- Flow on `POST /v1/chat/completions`: Auth → Chaos parse → Body validate → Pricing config → M2 candidate plan → Strict INR pricing gate → Cache config validate → Per-key RPM → Cache check (when enabled & DB configured) → M3 reserve + M2 execute → M3 settle + best-effort cache store.
- Response header: `x-tomato-cache: HIT | MISS | BYPASS`.
- On **HIT**: returns fresh `id` (`chatcmpl_cache_...`) and `created`, **omits `usage`** (never fabricates historical usage), skips M3 budget reservation/charging, and does **not** record M2 circuit-breaker success or EWMA latency.
- On **MISS**: stores only successfully completed, non-reasoning-only, non-tool, non-empty `stop`/`length` responses. Cache DB errors never fail an otherwise valid request.
- `GET /api/cache/stats` (Bearer `tmt_` auth required) returns team-scoped counters and `hit_rate = hits / (hits + misses)` (bypasses and embedding errors are excluded from the denominator).

## M3 Budgets, Token Accounting & Rate Limits (`0002` + `0003`)

### Schema Additions
- `teams.token_budget BIGINT NOT NULL DEFAULT 1000000 CHECK (token_budget >= 0)` (UTC calendar month budget).
- `api_keys.rpm_limit INTEGER NOT NULL DEFAULT 60 CHECK (rpm_limit > 0 AND rpm_limit <= 100000)` (existing keys backfilled from `teams.rpm_limit`).
- `api_key_rate_windows (team_id, api_key_id, window_start, request_count, updated_at)` — fixed 1-minute UTC windows per API key.
- `team_usage_periods (team_id, period_start, tokens_used, estimated_tokens_used, tokens_reserved, spend_inr, estimated_spend_inr, spend_reserved_inr, updated_at)` — UTC calendar month (`YYYY-MM-01`) aggregates and active reservations (`NUMERIC(14, 6)` INR precision).
- `usage_ledger` — one row per non-cache-hit request (`reserved` -> `completed` | `completed_usage_unavailable` | `failed` | `cancelled`). `input_tokens`, `output_tokens`, `total_tokens`, and `estimated_cost_inr` remain `NULL` when upstream omits usage (`usage_available = FALSE`), while estimated reservation charges are tracked separately. Cloudflare Neurons stay isolated in `provider_metering JSONB`.
- `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 7 tenant-owned tables (`teams`, `api_keys`, `api_key_rate_windows`, `team_usage_periods`, `usage_ledger`, `semantic_cache_entries`, `semantic_cache_stats`).

### Pricing & Exchange Rate Assumptions
- Zero vendor prices or FX rates are hardcoded in source or `wrangler.toml`.
- `ENFORCE_INR_BUDGET` is strict (`"true"` enforces budgets and requires validated `PROVIDER_COST_PROFILES_JSON` + `USD_TO_INR_RATE`; `"false"` never blocks on INR exhaustion even if pricing profiles are present).
- Pre-request token estimation (`estimateRequestTokens`) uses UTF-8 byte length + chat framing overhead (`4`/msg + `3`), defaults omitted output limit to `1024`, and clamps to `128,000` input / `32,768` output.

## Preserved M2 Notes
- Circuit breaker and EWMA latency tracker remain isolate-local in memory inside Cloudflare Workers (not globally coordinated across PoPs).
- Quality rankings remain provisional configured rankings until M6 evaluation data exists.
