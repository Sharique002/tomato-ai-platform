# Tomato AI Platform

**The LLM Gateway 40 Teams Ship On** — an OpenAI-compatible multi-provider LLM gateway designed for 40 product teams on a **strict ₹0 development & deployment budget**, built with Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + `pgvector`.

> **Current Phase: Phase 09.3 — Deployment-Ready Release Candidate (All M1–M8 Milestones Complete & Hardened)**
> Repository code, security hardening, Cloudflare Worker configs for both services (`apps/gateway` + `apps/refund-agent`), Neon `SECURITY DEFINER` / `BYPASSRLS` audit tooling, G2 streaming load test, and all automated tests are verified locally.

## Public Deployment Status (Honest)

| Component | Target Host (₹0, No Credit Card) | Public URL | Status |
|---|---|---|---|
| **Tomato AI Gateway** | Cloudflare Workers Free (`[env.production]` in `apps/gateway/wrangler.toml`) | **Pending deployment** | Blocked locally: `wrangler` is not logged in and `GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and Neon Hyperdrive ID are not configured in this environment. |
| **PostgreSQL 16 + pgvector** | Neon Free + Cloudflare Hyperdrive Free | **Pending provisioning** | Blocked locally: no Neon account/CLI (`neonctl`) authenticated. Local PG16 + `pgvector 1.0.0` lab verified. |
| **Refund-Resolution Agent** | Cloudflare Workers Free (`apps/refund-agent/wrangler.toml`) | **Pending deployment** | Blocked on Gateway public HTTPS URL + `wrangler login`. Pure Web-standard Worker dry-run verified (`908.44 KiB / gzip: 150.65 KiB`). |

No localhost URL, temporary tunnel, or expiring preview account is misrepresented as a public deployment. See [DEVELOPMENT.md](DEVELOPMENT.md#zero-cost-public-deployment-runbook) for exact one-shot deployment steps once accounts are authenticated.

## Problem Statement

Product teams shipping AI features typically couple directly to a single vendor SDK, duplicate auth/rate-limiting/budget logic, leak PII into prompts, lack semantic caching and prompt versioning, and have no unified observability or fallback during provider outages. Tomato AI centralizes those concerns behind a single OpenAI-compatible gateway (`POST /v1/chat/completions`) and demonstrates real adoption through an isolated customer refund-resolution reference agent (`apps/refund-agent`).

## Milestone Status (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | OpenAI-compatible gateway, SSE streaming, tool calling, Groq & Cloudflare Workers AI adapters, SHA-256 team API keys, `FORCE RLS` | Complete locally & CI green (`7e4bb5a` / `51949758117`; remote Neon/Workers deploy pending) |
| **M2** | Routing (`cheapest`/`fastest`/`best_quality`/`balanced`), retries/backoff, fallback, circuit breaker, `X-Tomato-Chaos` | Complete & CI green (`843611a` / `51953399352`) |
| **M3 / M3.1** | Atomic per-key RPM, monthly token/INR budgets, reservation/settlement, `completed_usage_unavailable` accounting | Complete locally & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`) |
| **M4** | Tenant-isolated semantic cache (`@cf/baai/bge-small-en-v1.5`, 384-d, `pgvector`) | Complete locally & CI green (`38d0a58` / `51957353698`; live embedding call optional/manual) |
| **M5 / M5.1** | PII redaction (incl. nested tool/refusal/schema text), `blocked_topics`, JSON Schema validation + 1 repair, static ReDoS guard | Complete & CI green (`1185cee` / `51961517854`, `d5060c2` / `51980241490`) |
| **M6 / M6.1** | Immutable prompt registry, dynamic version resolution, transactional promotion, 50-case datasets, 4-way eval engine | Complete & CI green (`4f1ba10` / `51990003779`, `694a2e9` / `52010679562`) |
| **M7 / M7.1** | Async traces, SQL `PERCENTILE_CONT` P50/P95, spend visibility, dashboard, `PUBLIC` ACL revocation, honest pricing coverage | Complete & CI green (`ffe6882`, `8a0ade2`, `e6c96b2`) |
| **M8 / M8.1 / M8.2** | Refund-resolution reference agent, item-selection validation, UTC clock, local HTTP runtime (`127.0.0.1:8788`), Worker target | Complete (`eef23c4`, `f662b1b`, `d740629`); release-hardened (`413` handling, `409` idempotency conflict, Worker bundle) |

## Architecture Overview

```text
Clients / Evaluator / Refund Agent (apps/refund-agent)
                    │  HTTPS + Bearer tmt_<secret>
                    ▼
        Tomato AI Gateway (apps/gateway, Hono on Cloudflare Workers)
        ├── Security headers, body limits (16 KiB / 1 MiB), eval rate limit
        ├── M1 Auth (SHA-256 hash lookup) + M5/M5.1 Guardrails & ReDoS checks
        ├── M6 Prompt Registry resolution + M4 Semantic Cache (pgvector)
        ├── M3 Atomic RPM + Token/INR Budget Reservation & Settlement
        ├── M2 Routing, Retries, Circuit Breaker & X-Tomato-Chaos Injection
        └── M7 Async Tracing (waitUntil) + Dashboard (/dashboard)
                    │
        ┌───────────┴───────────┐
        ▼                       ▼
Groq (openai/gpt-oss-20b)   Cloudflare Workers AI (@cf/zai-org/glm-4.7-flash + bge-small-en-v1.5)
                    │
                    ▼
   PostgreSQL 16 + pgvector (tomato_app NOSUPERUSER/NOBYPASSRLS + FORCE RLS)
   (Local lab now; Neon Free + Cloudflare Hyperdrive Free for production)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for full schema, RLS, security trade-offs, and free-tier hosting evaluation.

## Installation & Local Setup

Prerequisites: Node.js `>=22.19.0`, npm `>=10.0.0`, Docker Engine (for local PostgreSQL 16 + `pgvector`).

```bash
npm ci
cp .env.example .env.local              # fill placeholders locally; never commit
cp apps/gateway/.dev.vars.example apps/gateway/.dev.vars
```

Environment variable templates: [.env.example](.env.example) and [apps/gateway/.dev.vars.example](apps/gateway/.dev.vars.example). All secrets (`GROQ_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `DATABASE_URL`, `TOMATO_ADMIN_API_KEY`) must stay in untracked `.dev.vars` locally or `wrangler secret put --env production` remotely.

```bash
# Run local gateway (http://127.0.0.1:8787) and refund agent (http://127.0.0.1:8788)
npm run dev:gateway
npm run dev:refund-agent
```

## Verification Commands & Latest Verified Results

| Command | Result (Phase 09.3, Node `v22.24.0`, local WSL2) |
|---|---|
| `npm run typecheck` | Passed (`0` errors across all 5 workspaces) |
| `npm run test` | `17/17` test files, `104/104` tests passed (incl. competition contracts & Worker fail-closed tests) |
| `npm run test:pg` | `9/9` real PostgreSQL 16 + `pgvector 1.0.0` `tomato_app` RLS/concurrency tests passed |
| `npm run demo:refund-agent` | `2/2` files, `8/8` tests passed (`28/28` mocked/offline evaluation scenarios — not live model accuracy) |
| `npm --workspace=@tomato-ai/refund-agent run build` | Passed (`dist/index.mjs 893.5kb`) |
| `npm run check:gateway-bundle` | Passed, zero warnings (`1726.66 KiB / gzip: 302.52 KiB`) |
| `apps/refund-agent` Worker dry-run | Passed (`908.44 KiB / gzip: 150.65 KiB`) |
| `node scripts/db-provision-app-role.mjs --verify-only` | Passed (`tomato_app` unprivileged, `pgvector 1.0.0`, all 7 `SECURITY DEFINER` helpers verified: `owner_can_bypass_rls: true`, `public_exec: false`, `app_exec: true`) |
| `node scripts/load-test-stream.mjs` (G2, mock upstream) | `50/50` concurrent SSE streams, `0%` errors; overhead p50 `24.74 ms` / p95 `30.75 ms` (cold `0ms` mock), p50 `10.73 ms` / p95 `13.39 ms` (warm `15ms` mock) |

> **Scope note:** GitHub Actions CI (`ci.yml`) runs `npm run typecheck` and `npm run test` (mocked providers, zero quota spent). Real PostgreSQL 16 tests (`npm run test:pg`), Wrangler dry-runs, and live load checks run locally against `/home/shari/tomato-ai-lab`.

## Evaluator-Facing Endpoints & Safe Test Access

Never share or publish real admin or provider API keys. When deployed with `ENABLE_EVAL_ENDPOINTS=true` (`[env.production]` in [apps/gateway/wrangler.toml](apps/gateway/wrangler.toml)), evaluators provision an isolated temporary team key directly:

```bash
# 1. List supported provider IDs (matches X-Tomato-Chaos names exactly)
curl -sS https://<GATEWAY_URL>/api/eval/providers
# -> {"providers":["groq","cloudflare-workers-ai"]}

# 2. Provision an isolated test team and receive a one-time API key
curl -sS -X POST https://<GATEWAY_URL>/api/eval/team \
  -H "Content-Type: application/json" \
  -d '{"rpm":60,"budget_inr":100,"blocked_topics":["politics"]}'
# -> {"api_key":"tmt_<generated_secret>"}

# 3. Call the OpenAI-compatible gateway with auto-routing + chaos fallback
curl -sS -X POST https://<GATEWAY_URL>/v1/chat/completions \
  -H "Authorization: Bearer tmt_<generated_secret>" \
  -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","stream":false,"messages":[{"role":"user","content":"Hello"}]}'
```

Supported contracts: `POST /v1/chat/completions` (`stream: true`, tool calling, `response_format.type = "json_schema"`, `model: "auto"`), `GET /api/eval/providers`, `POST /api/eval/team` (rate-limited at `EVAL_TEAM_RPM_LIMIT`, default `30`/min/IP, max body `16 KiB`), `GET /dashboard`, `GET /api/observability/*`, `GET /api/traces/*`, `GET /api/cache/stats`, M6 `/api/prompts/*` & `/api/eval/{datasets,runs}/*`.

## Known Limitations

- **Public deployment pending user login & secrets:** Gateway, Neon Free DB, and Refund Agent Worker are configured and dry-run verified, not yet live on public HTTPS until `wrangler login`, Neon project creation, Hyperdrive setup, and provider secrets are added.
- **Free-tier provider quotas:** Groq Free (~10 RPM / 100 RPD / 8k TPM per model) and Cloudflare Workers AI Free (10,000 Neurons/day) limit sustained live load; automated tests and G2 load testing use mocked upstreams.
- **Pricing metadata:** No vendor rates or FX conversions are hardcoded or invented. `ENFORCE_INR_BUDGET` defaults to `false` until verified `PROVIDER_COST_PROFILES_JSON` and `USD_TO_INR_RATE` are supplied.
- **In-memory state:** Circuit breaker, EWMA latency tracker, `evalTeamRateBuckets`, `persistFailureCounter`, and `apps/refund-agent` drafts/tickets are isolate-local / in-memory (no real payments, no reviewer SSO/IdP, and revoked gateway keys are not independently revalidated on every local draft approval).
- **Pending optional endpoints:** `GET /v1/models` and `POST /v1/embeddings` return `501` (`not_implemented_error`); semantic cache embeddings run internally via Cloudflare Workers AI.

## AI Usage Log

This repository was developed with AI engineering assistance (Antigravity / Gemini coding agent) under the developer's direction, constraints, and review:

- **Architecture & design:** Multi-tenant PostgreSQL `FORCE RLS` + `SECURITY DEFINER` design, Hono Cloudflare Worker gateway layout, M2–M8 subsystem boundaries, and zero-cost hosting research.
- **Code generation:** TypeScript implementations across `@tomato-ai/contracts`, `@tomato-ai/providers`, `@tomato-ai/db`, `@tomato-ai/gateway`, and `@tomato-ai/refund-agent`, plus migration SQL (`0001`–`0007`), `scripts/db-provision-app-role.mjs`, and `scripts/load-test-stream.mjs`.
- **Debugging & security hardening:** Fixed HTTP `413` premature socket teardown, `409` idempotency-key conflicts, IPv6 URL formatting, nested-field PII redaction, ReDoS regex validation, `PUBLIC` ACL revocation on admin functions, honest partial-pricing reporting, and request body limits.
- **Test creation & verification:** Unit/contract Vitest suites (`104` tests), real PostgreSQL 16 RLS/concurrency suite (`9` tests), M8 `28`-scenario offline evaluation dataset, Worker bundle dry-runs, and G2 mock-upstream load benchmark.
- **Documentation & review:** Drafted `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, and `docs/STATUS.md`, ensuring every claim matches actual executed command output.

All commands, builds, database migrations, and tests were actually executed and inspected locally; unexecuted or credential-blocked items (live remote deployment) are explicitly disclosed rather than fabricated.

See [ARCHITECTURE.md](ARCHITECTURE.md), [DEVELOPMENT.md](DEVELOPMENT.md), and [docs/STATUS.md](docs/STATUS.md) for details.
