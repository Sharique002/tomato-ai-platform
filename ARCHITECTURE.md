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
| **M5/M5.1** | PII redaction, blocked topics, nested-field hardening & JSON Schema guardrails | Complete & CI green (`1185cee`, `d5060c2`) |
| **M6** | Prompt registry, datasets, evaluations and promotion | Implemented & locally verified (unit + PG16 `tomato_app` RLS) |
| **M7** | Tracing, metrics, dashboard and spend visibility | Not started |
| **M8** | Refund-resolution reference agent | Not started |

## M6 Prompt Registry & Evaluation Engine (`0005_prompt_registry_evaluations.sql`)

### Database Schema & Tenant Isolation (14 RLS-forced tenant tables total)
- **M6 tables (all `ENABLE` + `FORCE ROW LEVEL SECURITY` via `app.current_team_id`):** `prompt_templates`, `prompt_versions`, `prompt_deployments`, `eval_datasets`, `eval_dataset_cases`, `eval_runs`, `eval_results`.
- Composite foreign keys include `team_id` (and `prompt_id` / `dataset_id`) so cross-team references are impossible at the schema level.
- **Immutability:** `prompt_versions` grants `SELECT, INSERT` only to `tomato_app` (no `UPDATE`/`DELETE`) **plus** trigger `trg_prompt_versions_immutable` raising `55000` on any `UPDATE`.
- **Transactional Promotion:** `promotePromptVersion()` locks `prompt_templates FOR UPDATE`, flips `is_active = FALSE` on the prior active row in `prompt_deployments`, and inserts a new active row (partial unique index `idx_prompt_deployments_one_active` enforces at most one active version while keeping full promotion history).

### Safe Prompt Rendering & Chat Completions Integration
- `apps/gateway/src/prompts/renderer.ts` performs **single-pass** deterministic `{{var}}` substitution (no `eval`, no `new Function`, no recursive re-interpolation).
- Rejects unclosed `{{`, stray `}}`, nested braces, invalid identifiers, undeclared placeholders, missing required variables, unknown variables, wrong primitive types (`string`/`number`/`boolean` only), templates `> 32 KB`, variable values `> 8 KB`, and rendered output `> 64 KB`.
- `POST /v1/chat/completions` accepts optional `prompt: { name, version?, variables }` (mutually exclusive with `messages` — supplying both returns `400 ambiguous_prompt_input`). When `version` is omitted, the active version is resolved dynamically from PostgreSQL (no redeploy needed). Diagnostic headers `x-tomato-prompt-name` and `x-tomato-prompt-version` are attached on both JSON and SSE responses. Rendered messages flow straight through M5.1 → M5 → M4 → M3 → M2.

### Evaluation Datasets, 4-Way A/B Matrix & Metrics
- Deterministic rules (no LLM-as-judge): `exact_normalized`, `contains`, `json_schema` (validated at case-creation time via M5.1 `compileResponseJsonSchema`, including regex safety).
- Bounded sequential matrix (`<= 5` cases/run, max `20` generations): **A** (`version_a` × `model_a`), **B** (`version_a` × `model_b`), **C** (`version_b` × `model_a`), **D** (`version_b` × `model_b`). One failing case records `status = "error"` without aborting unrelated combinations.
- Metrics (`apps/gateway/src/evals/metrics.ts`): `accuracy_pct = passed_cases / total_cases * 100`, `avg_latency_ms`, nearest-rank `p50_latency_ms` / `p95_latency_ms`, token totals (`null` if any case lacked usage), and `estimated_cost_inr` (`null` when mock or when usage/pricing is unavailable). `latency_source` (`simulated` | `measured`) and `cost_source` (`mock` | `estimated` | `unavailable`) keep mock and live data strictly separated.

### Accounting & Security Modes
- **Mock mode (default, `mode: "mock"`):** runs safe rendering, M5/M5.1 PII redaction, and blocked-topic enforcement locally with a deterministic mock runner (zero network calls, zero quota spent, **zero writes** to authoritative `usage_ledger`, `cost_source = "mock"`, `estimated_cost_inr = null`).
- **Live mode (`mode: "live"`):** blocked (`403 live_eval_disabled`) unless operator explicitly sets `ENABLE_LIVE_EVAL_RUNS="true"`. Invokes `app.request("/v1/chat/completions", ...)` directly so every generation passes through M2 routing, M3 RPM/budget reservation & settlement (exactly once per call), M4 cache eligibility, and M5/M5.1 guardrails + repair accounting.

## Preserved M1–M5.1 Notes
- M5.1 nested-field PII redaction, blocked-topic scanning, and static regex safety (`safe-regex2` + `redos-detector`, `maxSteps: 2500`, `timeout: 200ms`) remain unchanged and protect rendered prompt messages as well.
- M4 semantic cache continues bypassing PII-bearing and `response_format` requests.
- Circuit breaker and EWMA latency tracker remain isolate-local; Neon Free + Hyperdrive deployment and live Cloudflare embedding verification remain pending.
