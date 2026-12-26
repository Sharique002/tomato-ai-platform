# Tomato AI — Architecture Overview

## Purpose & Constraints

Tomato AI is an **OpenAI-compatible LLM gateway** for **40 product teams** operating under a **₹0 development budget**:

- **Edge runtime:** Cloudflare Workers (`compatibility_flags = ["nodejs_compat"]`) + Hono (`apps/gateway`)
- **Language / tooling:** TypeScript + Node.js 22
- **Providers:**
  - `groq` — `openai/gpt-oss-20b` (`https://api.groq.com/openai/v1/chat/completions`, `reasoning_effort: "low"`, `include_reasoning: false`, `max_completion_tokens`)
  - `cloudflare-workers-ai` — `@cf/zai-org/glm-4.7-flash` (`https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1/chat/completions`, `chat_template_kwargs: { enable_thinking: false }`, `max_tokens`, Neuron metering separated into `meta.metering.neurons`)
- **Database architecture:**
  - **Local (verified):** PostgreSQL 16 + `pgvector 1.0.0` in `/home/shari/tomato-ai-lab` (`tomato-ai-pgvector` on `127.0.0.1:55432`)
  - **Remote target:** Neon Free PostgreSQL (unpooled host for migrations and Hyperdrive origin) + Cloudflare Hyperdrive (`HYPERDRIVE` binding) using `node-postgres` (`pg` `^8.23.1`) over TCP

## Multi-Tenant Request & Security Flow

```text
Caller (OpenAI-compatible HTTP client with Authorization: Bearer tmt_...)
  │
  ▼
apps/gateway (@tomato-ai/gateway)
  ├── x-request-id middleware (echoes safe ID or generates UUID)
  ├── GET  /health                  -> public (no API key required)
  ├── GET  /api/eval/providers      -> ENABLE_EVAL_ENDPOINTS="true" only -> { providers: ["groq", "cloudflare-workers-ai"] }
  ├── POST /api/eval/team           -> ENABLE_EVAL_ENDPOINTS="true" only -> creates team + hashed key -> { api_key: "tmt_..." }
  ├── POST /v1/chat/completions
  │     1. Extract Bearer token & validate `tmt_` format (401 on missing/malformed/invalid)
  │     2. SHA-256 hash key via Web Crypto & call `app_authenticate_api_key(key_hash)`
  │     3. Constant-time digest comparison & active/revoked check (401 on invalid/revoked)
  │     4. Construct trusted TenantContext from DB only (never trusts client `team_id`)
  │     5. Validate JSON & ChatCompletionRequestSchema (400 on invalid payload)
  │     6. Resolve model deterministically (`apps/gateway/src/routing.ts`):
  │        - Explicit: `groq/<model>`, `cloudflare-workers-ai/<model>`, `openai/gpt-oss-20b`, `@cf/...`
  │        - `auto` or any unrecognized model name -> team's stored `defaultProvider` / `routingPolicy`
  │     7. Dispatch to Groq or Cloudflare adapter (non-stream JSON or incremental SSE)
  │     8. Echo `x-request-id`, `x-tomato-provider`, `x-tomato-routing-mode`
  ├── GET  /v1/models               -> 501 not_implemented_error
  └── POST /v1/embeddings           -> 501 not_implemented_error
```

## Database Schema & Row-Level Security (`packages/db`)

Migration `0001_teams_and_api_keys.sql` creates:
- `schema_migrations` (`version`, `applied_at`) — inaccessible to the app role.
- `teams` (`id UUID`, `name`, `rpm_limit`, `budget_inr NUMERIC(14,4)`, `blocked_topics TEXT[]`, `routing_policy`, `default_provider`, `created_at`, `updated_at`).
- `api_keys` (`id UUID`, `team_id UUID FK`, `key_hash TEXT UNIQUE CHECK (~ '^[0-9a-f]{64}$')`, `key_prefix`, `active`, `created_at`, `last_used_at`, `revoked_at`, revoked/inactive CHECK constraint).

Security model:
- **Restricted application role (`tomato_app`):** `LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`. Has no direct `INSERT`/`DELETE` on `teams` or `api_keys` and no access to `schema_migrations`.
- **`ENABLE` + `FORCE ROW LEVEL SECURITY`:** Enforced on both `teams` and `api_keys`. Policies require `id` / `team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid`. Unset context yields zero rows.
- **Transaction pooling safety (Hyperdrive & `pg.Pool`):** All tenant-scoped queries run inside `withTenantTransaction()`, which issues `BEGIN`, `SELECT set_config('app.current_team_id', $1, true)` (`is_local = true`), executes queries, and `COMMIT`/`ROLLBACK`. PostgreSQL resets the setting automatically when the transaction ends, preventing cross-tenant context leakage across pooled connections.
- **Per-operation Worker client (`createPgClientRunner`):** Opens a fresh `pg.Client` against `env.HYPERDRIVE.connectionString` (or `env.DATABASE_URL` locally) and closes it in `finally`, avoiding cross-request socket errors inside Cloudflare Worker isolates.
- **Narrowly scoped `SECURITY DEFINER` entry points** (owned by migration owner, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE` to `tomato_app` only):
  - `app_authenticate_api_key(p_key_hash)` — exact 64-char SHA-256 lookup only; updates `last_used_at` for active unrevoked keys.
  - `app_provision_team_with_key(...)` — atomic team + hashed key creation; stores only SHA-256 hash and short non-secret prefix.

## Hyperdrive & Neon Deployment Notes

1. Create a dedicated restricted role in Neon Free PostgreSQL (never connect the Worker as the Neon owner/superuser).
2. Run `npm run db:migrate` against Neon's **direct unpooled** connection string (never through Hyperdrive).
3. Run `wrangler hyperdrive create` with Neon's **unpooled** host (no `-pooler` suffix) so Hyperdrive owns transaction pooling.
4. For local `wrangler dev`, supply `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` via untracked `.dev.vars` or shell env — never commit credentials into `wrangler.toml`.
5. Note: In Cloudflare Workers, `node-postgres` (`pg` `8.16.3+`; this repo uses `8.23.1`) requires `compatibility_flags = ["nodejs_compat"]` (already enabled in `apps/gateway/wrangler.toml`). Do not use `@neondatabase/serverless` with Hyperdrive because Hyperdrive requires TCP.

## Mandatory Requirements M1–M8 Overview

| ID | Capability Area | Status |
|---|---|---|
| **M1** | OpenAI-compatible gateway, streaming, tool calling, persistent team provisioning & API-key auth | `IMPLEMENTED` / `TESTED` (local PG + mocked providers); pending `LIVE_VERIFIED` through gateway with real Groq/Cloudflare credentials |
| **M2** | Intelligent routing (`cheapest`, `fastest`, `best_quality`), retries, circuit breakers & fallback | Not started (schema stores `routing_policy` and `default_provider`; `auto` routes deterministically via `default_provider`) |
| **M3** | Per-team rate limiting (`rpm_limit`) & concurrency controls | Not started (`rpm_limit` stored & returned in trusted `TenantContext`) |
| **M4** | Tenant-isolated semantic caching (`pgvector`) | Not started (Phase 00-B local `pgvector 1.0.0` lab ready) |
| **M5** | Usage metering, Neurons tracking & INR budgets (`budget_inr`) | Not started (`budget_inr` stored as `NUMERIC(14,4)`; adapter separates `meta.metering.neurons`) |
| **M6** | Content/topic policy enforcement (`blocked_topics`) & guardrails | Not started (`blocked_topics` stored & returned in trusted `TenantContext`) |
| **M7** | Observability, audit logging & prompt evaluation harness | Not started (`x-request-id` and feature-flagged `/api/eval/*` hooks implemented) |
| **M8** | Admin dashboard & self-service team management | Not started |
