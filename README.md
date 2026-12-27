# Tomato AI Platform

**The LLM Gateway 40 Teams Ship On** — an OpenAI-compatible multi-provider LLM gateway designed for 40 product teams under a **strict ₹0 free-tier design objective**, built with Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq (`openai/gpt-oss-20b`), Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash` chat + `@cf/baai/bge-small-en-v1.5` 384-d embeddings), and PostgreSQL 16 + `pgvector`.

> **Current Phase: Production Deployed & Verified on Cloudflare Workers + Neon (December 27, 2026)**
> Commit `76620b56bd305dada30e817732728fbb10ea5405` is live on Cloudflare Workers Free with Cloudflare Hyperdrive, Neon PostgreSQL (Singapore, `pgvector 0.8.7`, restricted `tomato_app` role), and Service Binding `TOMATO_GATEWAY`. GitHub Actions CI Run `#21` (`52122669915`) passed (`SUCCESS`, ~20s). See [DEPLOYMENT.md](DEPLOYMENT.md), [docs/STATUS.md](docs/STATUS.md), and [AI_USAGE.md](AI_USAGE.md).

## Live Production Environment (Verified December 27, 2026)

| Component | Platform / Infrastructure | Public URL | Status |
|---|---|---|---|
| **Tomato AI Gateway** | Cloudflare Workers Free + Hyperdrive (`HYPERDRIVE`) | https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/ | **Live** (`/` & `/health` HTTP 200, `databaseConfigured: true`) |
| **Refund-Resolution Agent** | Cloudflare Workers Free + Service Binding `TOMATO_GATEWAY` | https://tomato-refund-agent.tomato-ai-gateway.workers.dev/ | **Live** (`/` HTTP 200, `simulated_only: true`, `direct_provider_access: false`) |
| **Refund Agent Health** | Cloudflare Workers Free | https://tomato-refund-agent.tomato-ai-gateway.workers.dev/health | **Live** (HTTP 200) |
| **PostgreSQL + pgvector** | Neon PostgreSQL (Singapore) via Cloudflare Hyperdrive | Private via `HYPERDRIVE` binding | **Connected** (`tomato_app` role, remote `pgvector 0.8.7`; local PG16 lab `pgvector 1.0.0`) |

### Verified Production Smoke Tests (December 27, 2026)

These are **manual production smoke tests**, distinct from automated GitHub Actions CI unit/contract tests:

- **Gateway (`https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/`):**
  - `/` HTTP `200`, `/health` HTTP `200`, `databaseConfigured: true`.
  - Groq provider configured (`CLOSED` circuit breaker); Cloudflare Workers AI provider configured (`CLOSED` circuit breaker).
  - `/api/eval/providers` returned `groq` and `cloudflare-workers-ai`.
- **Refund Agent (`https://tomato-refund-agent.tomato-ai-gateway.workers.dev/`):**
  - `/` HTTP `200`, `/health` HTTP `200`, `simulated_only: true`, `direct_provider_access: false`.
- **End-to-End Live AI Refund Workflow (`ORD-1002`):**
  - Order `ORD-1002` (Ceramic Mug Set), complaint: damaged item, cracked handle.
  - Deterministic eligibility: `eligible`, refund amount: `INR 850`, policy: `POL-REFUND-DMG-14`.
  - Live inference provider: **Groq**, model: `openai/gpt-oss-20b`, gateway-reported latency: `3,497 ms`.
  - JSON Schema validation succeeded with `0` repair attempts; all `10` workflow stages completed.
  - Simulated refund draft created and approved by `demo-human-reviewer` (*simulated approval only — no real financial transaction or external payment execution occurred*).

See [DEPLOYMENT.md](DEPLOYMENT.md) for redeployment instructions and the verified secondary Vercel Node.js Function adapter target (`api/index.ts` → `src/vercel.ts`, not deployed).

## Problem Statement

Product teams shipping AI features typically couple directly to a single vendor SDK, duplicate auth/rate-limiting/budget logic, leak PII into prompts, lack semantic caching and prompt versioning, and have no unified observability or fallback during provider outages. Tomato AI centralizes those concerns behind a single OpenAI-compatible gateway (`POST /v1/chat/completions`) and demonstrates real adoption through an isolated customer refund-resolution reference agent (`apps/refund-agent`).

## Milestone Status (M1–M8)

| Milestone | Scope | Status |
|---|---|---|
| **M1** | OpenAI-compatible gateway, SSE streaming, tool calling, Groq & Cloudflare Workers AI adapters, SHA-256 team API keys, `FORCE RLS` | Complete, CI green (`7e4bb5a` / `51949758117`) & deployed on Cloudflare Workers + Neon (Dec 27, 2026) |
| **M2** | Routing (`cheapest`/`fastest`/`best_quality`/`balanced`), retries/backoff, fallback, circuit breaker, `X-Tomato-Chaos` | Complete, CI green (`843611a` / `51953399352`) & deployed (both breakers `CLOSED`) |
| **M3 / M3.1** | Atomic per-key RPM, monthly token/INR budgets, reservation/settlement, `completed_usage_unavailable` accounting | Complete locally & CI green (`b2b744f` / `51954620745`, `b4ee5c2` / `51955641700`) |
| **M4** | Tenant-isolated semantic cache (`@cf/baai/bge-small-en-v1.5`, 384-d, `pgvector`) | Complete locally & CI green (`38d0a58` / `51957353698`; live embedding call optional/manual) |
| **M5 / M5.1** | PII redaction (incl. nested tool/refusal/schema text), `blocked_topics`, JSON Schema validation + 1 repair, static ReDoS guard | Complete & CI green (`1185cee` / `51961517854`, `d5060c2` / `51980241490`; live JSON Schema check passed on `ORD-1002`) |
| **M6 / M6.1** | Immutable prompt registry, dynamic version resolution, transactional promotion, 50-case datasets, 4-way eval engine | Complete & CI green (`4f1ba10` / `51990003779`, `694a2e9` / `52010679562`) |
| **M7 / M7.1** | Async traces, SQL `PERCENTILE_CONT` P50/P95, spend visibility, dashboard, `PUBLIC` ACL revocation, honest pricing coverage | Complete & CI green (`ffe6882`, `8a0ade2`, `e6c96b2`) |
| **M8 / M8.1 / M8.2** | Refund-resolution reference agent, item-selection validation, UTC clock, local HTTP runtime (`127.0.0.1:8788`), Worker target | Complete (`eef23c4`, `f662b1b`, `d740629`), live on Cloudflare Workers via `TOMATO_GATEWAY` (`76620b5`, Run `#21`) |

## Architecture Overview

```text
Browser / Client
    |
    v
Tomato Refund Agent (Cloudflare Workers Free)
    |
    | Cloudflare Service Binding: TOMATO_GATEWAY
    v
Tomato AI Gateway (Cloudflare Workers Free, Hono)
    |
    +---- Groq (openai/gpt-oss-20b)
    |
    +---- Cloudflare Workers AI (@cf/zai-org/glm-4.7-flash + bge-small-en-v1.5)
    |
    +---- Cloudflare Hyperdrive (binding: HYPERDRIVE)
               |
               v
          Neon PostgreSQL (Singapore, role: tomato_app)
          + pgvector (0.8.7 remote / 1.0.0 local lab)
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

| Command | Result (Phase 09.4, Node `v22.24.0`, local WSL2) |
|---|---|
| `npm run typecheck` | Passed (`0` errors across all 5 workspaces) |
| `npm run test` | `18/18` test files, `107/107` tests passed (incl. competition contracts, Worker fail-closed & Vercel adapter tests) |
| `npm run test:pg` | `9/9` real PostgreSQL 16 + `pgvector 1.0.0` `tomato_app` RLS/concurrency tests passed |
| `npm run demo:refund-agent` | `2/2` files, `8/8` tests passed (`28/28` mocked/offline evaluation scenarios — not live model accuracy) |
| `npm --workspace=@tomato-ai/refund-agent run build` | Passed (`dist/index.mjs 893.5kb`) |
| `npm run check:gateway-bundle` | Passed, zero warnings (`1727.16 KiB / gzip: 302.71 KiB`) |
| `apps/refund-agent` Worker dry-run | Passed (`908.44 KiB / gzip: 150.65 KiB`) |
| Vercel `api/index.ts` `esbuild` bundle check | Passed (`gateway`: `204.4kb`, `refund-agent`: `56.2kb`, `--packages=external`) |
| `node scripts/db-provision-app-role.mjs --verify-only` | Passed (`tomato_app` unprivileged, `pgvector 1.0.0`, all 7 `SECURITY DEFINER` helpers verified) |
| `node scripts/load-test-stream.mjs` (G2, mock upstream) | `50/50` (`0%` error): Phase 09.3 idle run p95 `30.75 ms` cold / `13.39 ms` warm; Phase 09.4 loaded/throttled WSL run (`loadavg 1.69`, 50M loop `793.9 ms`) p95 `87.19–91.46 ms` cold / `54.67–67.30 ms` warm |

> **Scope note:** Automated **GitHub Actions CI** (`ci.yml`) runs `npm run typecheck` and `npm run test` (mocked providers, zero quota spent). Latest deployment-sync CI: commit `76620b56bd305dada30e817732728fbb10ea5405`, **Run `#21`** ([52122669915](https://github.com/Sharique002/tomato-ai-platform/actions/runs/52122669915)) — `Typecheck and Test`: **SUCCESS** (~20s total). Real PostgreSQL 16 tests (`npm run test:pg`), Wrangler dry-runs, and G2 mock-upstream load checks run locally against `/home/shari/tomato-ai-lab`, separate from the **manual production smoke tests** recorded above.

## Evaluator-Facing Endpoints & Safe Test Access

Never share or publish real admin or provider API keys. Production runs with `ENABLE_EVAL_ENDPOINTS=true` (`[env.production]` in [apps/gateway/wrangler.toml](apps/gateway/wrangler.toml)), so evaluators provision an isolated temporary team key directly:

```bash
# 1. List supported provider IDs (matches X-Tomato-Chaos names exactly)
curl -sS https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/api/eval/providers
# -> {"providers":["groq","cloudflare-workers-ai"]}

# 2. Provision an isolated test team and receive a one-time API key
curl -sS -X POST https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/api/eval/team \
  -H "Content-Type: application/json" \
  -d '{"rpm":60,"budget_inr":100,"blocked_topics":["politics"]}'
# -> {"api_key":"tmt_<generated_secret>"}

# 3. Call the OpenAI-compatible gateway with auto-routing + chaos fallback
curl -sS -X POST https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer tmt_<generated_secret>" \
  -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","stream":false,"messages":[{"role":"user","content":"Hello"}]}'
```

Supported contracts: `POST /v1/chat/completions` (`stream: true`, tool calling, `response_format.type = "json_schema"`, `model: "auto"`), `GET /api/eval/providers`, `POST /api/eval/team` (rate-limited at `EVAL_TEAM_RPM_LIMIT`, default `30`/min/IP, max body `16 KiB`), `GET /dashboard`, `GET /api/observability/*`, `GET /api/traces/*`, `GET /api/cache/stats`, M6 `/api/prompts/*` & `/api/eval/{datasets,runs}/*`.

## Known Limitations (Important Disclosures)

The Refund-Resolution Reference Agent is a **demonstration reference application**, **not** a production financial processing system.

1. **In-memory refund state:** Refund Agent drafts and tickets are stored in isolate-local in-memory storage.
2. **Non-durable persistence:** Draft persistence across Cloudflare Worker restarts or isolate changes is not guaranteed.
3. **Simulated approvals only:** Refund approval is simulated (`simulated_only: true`), with no real payment integration or external financial execution.
4. **No production reviewer SSO:** Reviewer authentication is not a production SSO/identity-provider implementation; reviewer identity is client-supplied (and revoked gateway keys are not independently revalidated on every local draft read/approval).
5. **Single-provider live smoke evidence:** Cloudflare Workers AI is configured (`CLOSED` circuit breaker), but the demonstrated live production inference (`ORD-1002`) was verified using **Groq** (`openai/gpt-oss-20b`). Do not assume both providers passed live inference testing in that check.
6. **Unimplemented OpenAI endpoints:** `/v1/models` and `/v1/embeddings` remain unimplemented (`501 not_implemented_error`); semantic cache embeddings run internally via Cloudflare Workers AI REST API.
7. **Unimplemented optional/bonus features:** Hindi/Devanagari PII handling, shadow traffic (`G3`), and MCP remain unimplemented (along with full team/key/routing CRUD Admin UI beyond the `/dashboard` observability view, A/B routing traffic splits, and gateway-wide prompt-injection filtering).
- **Cost & free-tier note:** Designed for a strict ₹0 objective using selected free-tier services (Cloudflare Workers Free, Hyperdrive, Neon PostgreSQL Free, Groq Free, Cloudflare Workers AI Free). No paid upgrades were intentionally provisioned; this is **not** an independently audited zero invoice.
- **Additional runtime caveats:** Groq Free (~10 RPM / 100 RPD / 8k TPM per model) and Cloudflare Workers AI Free (10,000 Neurons/day) cap sustained live traffic. No vendor rates or FX rates are hardcoded (`ENFORCE_INR_BUDGET=false` by default). Circuit breaker, EWMA latency tracker, `evalTeamRateBuckets`, and `persistFailureCounter` are isolate-local.

## AI Usage Log

See [AI_USAGE.md](AI_USAGE.md) for the complete, transparent record of AI engineering assistance (architecture, code generation, debugging, testing, and documentation). Every reported metric, test count, bundle size, and CI result matches actual executed or user-reported verification output.

See [ARCHITECTURE.md](ARCHITECTURE.md), [DEPLOYMENT.md](DEPLOYMENT.md), [DEVELOPMENT.md](DEVELOPMENT.md), and [docs/STATUS.md](docs/STATUS.md) for details.
