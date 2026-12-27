# Tomato AI — Deployment Guide (₹0 Free Tiers)

This guide covers the **selected primary platform (Cloudflare-first)**, the **secondary verified runtime target (Vercel Node.js Functions)**, and **Neon Free PostgreSQL + `pgvector`**.

> **Current live status (Verified December 27, 2026):** **Option A (Cloudflare Workers Free + Cloudflare Hyperdrive + Neon PostgreSQL Singapore)** is **live in production** at commit `76620b56bd305dada30e817732728fbb10ea5405` (CI Run `#21` / [52122669915](https://github.com/Sharique002/tomato-ai-platform/actions/runs/52122669915) — `SUCCESS`). **Option B (Vercel Node.js Functions)** remains implemented and bundle-verified as a secondary target (not deployed).

## Live Production Environment (December 27, 2026)

| Service | Live URL / Binding | Infrastructure & Role | Verification |
|---|---|---|---|
| **Tomato AI Gateway** | https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/ | Cloudflare Workers Free, Hyperdrive binding `HYPERDRIVE` | `/` HTTP `200`, `/health` HTTP `200`, `databaseConfigured: true`, Groq & Workers AI configured (`CLOSED`), `/api/eval/providers` returned both |
| **Refund-Resolution Agent** | https://tomato-refund-agent.tomato-ai-gateway.workers.dev/ | Cloudflare Workers Free, Service Binding `TOMATO_GATEWAY` | `/` HTTP `200`, `/health` HTTP `200` ([/health](https://tomato-refund-agent.tomato-ai-gateway.workers.dev/health)), `simulated_only: true`, `direct_provider_access: false` |
| **Database** | Private via `HYPERDRIVE` binding | Neon PostgreSQL (Singapore), restricted app role `tomato_app`, remote `pgvector 0.8.7` | Connected (`databaseConfigured: true`); local PG16 lab remains `pgvector 1.0.0` |

### Verified End-to-End Live Workflow (December 27, 2026)
- Manual production test (separate from GitHub Actions CI mocked unit tests): `ORD-1002` (Ceramic Mug Set — damaged item, cracked handle) → deterministic `eligible`, `INR 850`, `POL-REFUND-DMG-14` → live inference via **Groq** (`openai/gpt-oss-20b`, gateway latency `3,497 ms`, JSON Schema valid, `0` repair attempts) → `10` workflow stages completed → simulated draft created and approved by `demo-human-reviewer`.
- Approval is **simulated** (`simulated_only: true`); no real financial transaction occurred.

### Cost & Limitations Notice
- Uses selected free-tier services; no paid upgrades were intentionally provisioned (strict ₹0 design objective — not an independently audited zero invoice).
- Drafts/tickets live in isolate-local memory (not guaranteed across Worker restarts/isolates); reviewer identity is client-supplied (no production SSO); Cloudflare Workers AI is configured (`CLOSED`) while demonstrated live inference used Groq only; `/v1/models`, `/v1/embeddings`, Hindi/Devanagari PII, shadow traffic, and MCP remain unimplemented.

---

## 1. Platform Selection Matrix

| Dimension | Option A: Cloudflare-First *(Selected Primary)* | Option B: Vercel-First *(Supported Adapter)* | Option C: Hybrid |
|---|---|---|---|
| **Cost** | **₹0** (no credit card; hard daily caps) | **₹0** Hobby (non-commercial personal only; pauses on cap) | **₹0** |
| **Public HTTPS** | Automatic `*.workers.dev` HTTPS | Automatic `*.vercel.app` HTTPS | Both |
| **Hono Compatibility** | Native (`src/index.ts`, `src/worker.ts`) | Verified (`api/index.ts` → `src/vercel.ts`, `process.env` bridge) | Mixed |
| **SSE Streaming** | Native, zero buffering (`x-accel-buffering: no`) | Supported on Fluid Compute Node.js runtime (`x-accel-buffering: no`) | Native |
| **Two Providers** | Groq + Cloudflare Workers AI REST API | Groq + Cloudflare Workers AI REST API (no `env.AI` binding needed) | Same |
| **PostgreSQL + pgvector** | Neon Free via **Hyperdrive Free** (~20 origin conns, zero egress) | Neon Free pooled endpoint (`DATABASE_URL`, `?sslmode=require`) | Hyperdrive |
| **Async Traces** | `executionCtx.waitUntil(task)` | `Symbol.for("@vercel/request-context")` `waitUntil(task)` | Same |
| **Sleep / Cold Starts** | Workers never sleep (Neon auto-suspends after 5 min idle) | Fluid Compute serverless cold starts + Neon 5-min idle suspend | Workers never sleep |
| **Commercial Terms** | No personal-only restriction on Workers Free | **Hobby is non-commercial only** (check competition eligibility) | Same |
| **Deployment Effort** | Lowest (matches repo architecture natively) | Low (requires setting monorepo Root Directory per project) | Higher (2 dashboards) |

**Decision:** **Option A (Cloudflare Workers Free + Hyperdrive Free + Neon Free)** is the primary recommended target. **Option B (Vercel Node.js Functions)** is implemented and bundle-verified as a zero-duplication fallback via shared `createApp()` and `worker.ts`.

---

## 2. Database Setup (Neon Free + `pgvector` + `FORCE RLS`)

1. Create a free project on Neon (no credit card required; `1 GB` storage, `100 CU-hrs/mo`, `5 GB` egress, auto-suspends after 5 min idle).
2. In the Neon SQL Editor, enable `pgvector`:
   ```sql
   CREATE EXTENSION IF NOT EXISTS vector;
   ```
3. Copy Neon's **unpooled** `neondb_owner` connection string into your shell only (never commit):
   ```bash
   export MIGRATION_DATABASE_URL="postgresql://neondb_owner:<PASSWORD>@<UNPOOLED_HOST>/neondb?sslmode=require"
   export TOMATO_APP_DB_PASSWORD="<STRONG_RANDOM_MIN_16_CHARS>"
   ```
4. Apply migrations `0001`–`0007`, provision the unprivileged raw-SQL `tomato_app` role (does **not** inherit `neon_superuser` / `BYPASSRLS`), and run the read-only security audit:
   ```bash
   npm run db:migrate
   npm run db:provision-app-role
   node scripts/db-provision-app-role.mjs --verify-only
   ```
   `--verify-only` must confirm: `tomato_app` has `rolsuper:false, rolbypassrls:false`, `PGVECTOR_VERSION` is present, and all 7 `SECURITY DEFINER` helpers report `owner_can_bypass_rls:true`, `public_exec:false`, `app_exec:true`.

---

## 3. Option A — Cloudflare Workers Deployment (Primary — Currently Live)

Production is already deployed (commit `76620b56bd305dada30e817732728fbb10ea5405`, using Hyperdrive binding `HYPERDRIVE` in [apps/gateway/wrangler.toml](apps/gateway/wrangler.toml) and Service Binding `TOMATO_GATEWAY` in [apps/refund-agent/wrangler.toml](apps/refund-agent/wrangler.toml)). Use the commands below to reproduce or redeploy:

```bash
# Authenticate Wrangler (interactive OAuth)
npx wrangler login

# Create Hyperdrive pointing to tomato_app (NEVER neondb_owner)
npx wrangler hyperdrive create tomato-ai-prod \
  --connection-string="postgresql://tomato_app:<TOMATO_APP_DB_PASSWORD>@<UNPOOLED_HOST>/neondb?sslmode=require"
# Set the returned Hyperdrive ID in [[env.production.hyperdrive]] in apps/gateway/wrangler.toml.

# Deploy Gateway (ENABLE_EVAL_ENDPOINTS="true" in [env.production])
cd apps/gateway
npx wrangler secret put GROQ_API_KEY --env production
npx wrangler secret put CLOUDFLARE_ACCOUNT_ID --env production
npx wrangler secret put CLOUDFLARE_API_TOKEN --env production
npx wrangler secret put TOMATO_ADMIN_API_KEY --env production   # optional; never reuse tmt_*
npx wrangler deploy --env production

# Deploy Refund-Resolution Reference Agent (Service Binding TOMATO_GATEWAY + zero provider keys)
cd ../refund-agent
npx wrangler deploy --env production --var GATEWAY_BASE_URL:https://tomato-ai-gateway.tomato-ai-gateway.workers.dev
```

### Cloudflare Free-Plan Limits
- **Workers Free:** `100,000 req/day`, `10 ms` CPU/invocation, `128 MB` RAM, `50` external subrequests/req, `64 MiB` uncompressed bundle (`1.73 MiB` gateway / `0.91 MiB` refund agent).
- **Hyperdrive Free:** ~`20` max origin connections, zero egress fees, resets daily `00:00 UTC`.
- **Cloudflare Workers AI Free:** `10,000` Neurons/day (resets `00:00 UTC`).
- **Groq Free:** ~`10 RPM` / `100 RPD` / `8,000 TPM` / `200,000 TPD` per model.

---

## 4. Option B — Vercel Node.js Functions Deployment (Verified Secondary Adapter)

Because `hono@5.0.6` has no `./vercel` export, Tomato AI exposes Web-standard adapters wrapping the exact same Hono apps:
- Gateway: [apps/gateway/api/index.ts](apps/gateway/api/index.ts) → [apps/gateway/src/vercel.ts](apps/gateway/src/vercel.ts) + [apps/gateway/vercel.json](apps/gateway/vercel.json) (`maxDuration: 60`)
- Refund Agent: [apps/refund-agent/api/index.ts](apps/refund-agent/api/index.ts) → [apps/refund-agent/src/vercel.ts](apps/refund-agent/src/vercel.ts) + [apps/refund-agent/vercel.json](apps/refund-agent/vercel.json) (`maxDuration: 30`)

Import the GitHub repo into Vercel as **two projects**:
1. **Gateway project:** Root Directory `apps/gateway` (leave "Include files outside root directory" enabled so `@tomato-ai/*` workspaces resolve).
   - Environment Variables (Production): `ENVIRONMENT=production`, `ENABLE_EVAL_ENDPOINTS=true`, `EVAL_TEAM_RPM_LIMIT=30`, `ENFORCE_INR_BUDGET=false`, `SEMANTIC_CACHE_ENABLED=true`, `SEMANTIC_CACHE_SIMILARITY_THRESHOLD=0.92`, `SEMANTIC_CACHE_TTL_SECONDS=300`, `ENABLE_LIVE_EVAL_RUNS=false`, `DATABASE_URL=<NEON_POOLED_TOMATO_APP_URL>?sslmode=require`, `GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, optional `TOMATO_ADMIN_API_KEY`.
2. **Refund-Agent project:** Root Directory `apps/refund-agent`.
   - Environment Variables (Production): `GATEWAY_BASE_URL=https://<YOUR_VERCEL_GATEWAY_URL>`, `ALLOW_HTTP_GATEWAY=false`.

Local Vercel dev: `npx vercel dev` inside `apps/gateway` or `apps/refund-agent` (after `vercel login`).

### Vercel Hobby-Plan Limits & Terms
- **Non-commercial / personal use only.**
- `1,000,000` invocations/mo, `4` Active CPU-hrs/mo, `360 GB-hrs` provisioned memory/mo, `2 GB / 1 vCPU` fixed, `300s` max duration (Fluid Compute), `100 GB` Fast Data Transfer, `250 MB` uncompressed bundle. Exceeding limits pauses project temporarily (no auto-charge).

---

## 5. Post-Deploy Public Verification Checklist

Manual smoke checks run against production on December 27, 2026 confirmed `/health`, `/`, `databaseConfigured: true`, `/api/eval/providers`, both breakers `CLOSED`, Refund Agent health/UI, and `ORD-1002` end-to-end Groq inference. To re-verify safely (minimal requests to conserve Groq & Workers AI free daily quotas):
```bash
# Gateway health & evaluator contracts
curl -sS https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/health
curl -sS https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/api/eval/providers
# -> {"providers":["groq","cloudflare-workers-ai"]}

KEY=$(curl -sS -X POST https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/api/eval/team \
  -H "Content-Type: application/json" \
  -d '{"rpm":60,"budget_inr":100,"blocked_topics":["politics"]}' | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.api_key)")

curl -sS -X POST https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","stream":false,"messages":[{"role":"user","content":"Explain the refund policy."}]}'

# Reverse chaos direction (confirm groq fallback)
curl -sS -X POST https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=cloudflare-workers-ai" \
  -d '{"model":"auto","stream":false,"messages":[{"role":"user","content":"Say ok."}]}'

# Refund agent health & UI
curl -sS https://tomato-refund-agent.tomato-ai-gateway.workers.dev/health
```
Then open `https://tomato-ai-gateway.tomato-ai-gateway.workers.dev/dashboard` and `https://tomato-refund-agent.tomato-ai-gateway.workers.dev/` in an **incognito browser** (zero console errors, no localhost URLs, no exposed secrets).

---

## 6. Rollback, Monitoring & Troubleshooting

- **Cloudflare rollback:** `npx wrangler deployments list --env production && npx wrangler rollback --env production`
- **Vercel rollback:** Vercel Dashboard → Deployments → select prior green build → **Promote to Production** (or `npx vercel rollback`).
- **Logs:** `npx wrangler tail --env production` (Cloudflare) or Vercel Dashboard → Logs.
- **Database pruning (keep < 1 GB Neon Free):** `MIGRATION_DATABASE_URL="..." npm run db:prune-traces -- --days 30 --dry-run` (never touches `usage_ledger` or `team_usage_periods`).
- **Uptime polling:** Poll `GET /health` only — **never** poll `POST /v1/chat/completions` (protects free provider quotas through 31 January 2027).
- **Common errors:**
  - `503 database_not_configured`: Hyperdrive binding or `DATABASE_URL` missing.
  - `503 gateway_not_configured` (refund agent): `GATEWAY_BASE_URL` missing or non-HTTPS.
  - Empty admin observability rows on Neon: run `node scripts/db-provision-app-role.mjs --verify-only` to verify `owner_can_bypass_rls:true`.
  - `429 eval_team_rate_limited`: `EVAL_TEAM_RPM_LIMIT` exceeded (default `30`/min/IP); wait for `Retry-After`.
