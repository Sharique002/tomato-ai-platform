# Tomato AI — Status & Milestone Acceptance Matrix

**Last Updated:** 2026-12-26 (Phase 06 / M5 + M5.1 Security Hardening)
**Budget:** ₹0 local development only

> **Verification scope note:** GitHub Actions CI (`ci.yml`) runs `npm run typecheck` and `npm run test` (unit/contract tests with mocked providers). Real PostgreSQL 16 + `pgvector` tests (`npm run test:pg`) and Wrangler dry-run checks (`npm run check:gateway-bundle`) run locally against `/home/shari/tomato-ai-lab`.

## M1 — Gateway, Provider Integration, Streaming, Tools & Team API Keys
**Status: LOCALLY VERIFIED & CI GREEN** *(run `51949758117` on `7e4bb5a`; public Neon Free + Cloudflare Hyperdrive deployment pending)*

## M2 — Routing, Fallback, Retries, Circuit Breakers & Chaos
**Status: IMPLEMENTED & MOCK-TESTED, CI GREEN** *(Phase 03, run `51953399352` on `843611a`)*

## M3 — Team Budgets, Token Limits & RPM Limits
**Status: IMPLEMENTED, LOCALLY VERIFIED & CI GREEN** *(Phase 04 run `51954620745` on `b2b744f`; Phase 04.1 run `51955641700` on `b4ee5c2`; mocked providers + real local PG16 RLS/concurrency)*

## M4 — Tenant-Isolated Semantic Cache
**Status: COMPLETE (LOCALLY VERIFIED & CI GREEN)** *(commit `38d0a58417708f57650e37958dc300092550df73`, run `51957353698`; docs run `51960103354`; mocked embeddings in CI, live Cloudflare embedding call optional/manual)*

## M5 — PII Redaction, Blocked Topics & JSON Schema Guardrails
**Status: COMPLETE & CI GREEN** *(M5 commit `1185ceec63f3987b76d7ffc1562e82b95659d789`, GitHub Actions run `51961517854` — `Success`; M5.1 hardening verified locally, CI checked on push)*

### M5.1 Security Hardening Additions
- Nested-field PII redaction & blocked-topic checks covering `assistant.tool_calls[].function.arguments` (JSON-aware values only; conservative raw fallback on malformed JSON; depth capped at `32` failing closed `400`), `assistant.refusal`, `messages[].name`, `tools[].function.description`, schema descriptive keywords (`description`, `title`, `$comment`) on `tools[].function.parameters` and `response_format.json_schema.schema`, `response_format.json_schema.description`, and `user`.
- Redaction & topic blocking now run **before** `compileResponseJsonSchema()` so repair prompts never receive unredacted schema descriptions.
- Deterministic static regex-safety policy applied to `pattern` and every `patternProperties` key (length `<= 256`, no backreferences/lookarounds, quantifier bounds `<= 64`, `safe-regex2`, and `redos-detector` direct + anchored checks with `maxScore: 50`, `maxSteps: 2500`, `timeout: 200ms`, fail closed `400 invalid_json_schema`).
- **Remaining M5.1 limitations:** static regex analysis is defense-in-depth rather than a formal linear-time RE2 proof; regex PII redaction does not cover free-text person names/addresses; schema `const`/`default`/`enum` values and property identifiers are intentionally preserved unredacted to keep schemas structurally valid.

| Requirement | Status | Evidence |
|---|---|---|
| Deterministic PII redaction (email, Aadhaar before phone, PAN, Indian/intl phones, non-mutating, false-positive checks) | `IMPLEMENTED` + `TESTED` | `apps/gateway/src/guardrails/pii.ts` + `m5.guardrails.test.ts` (zero raw PII reaches providers, embeddings, or cache) |
| Team-scoped `blocked_topics` (normalized word/phrase matching, no dynamic RegExp, HTTP `403 blocked_topic` before RPM/cache/M3/providers) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m5.guardrails.test.ts` (Team A vs Team B isolated, generic message) + `postgres.rls.test.ts` (0 ledger rows, 0 fetch calls) |
| Local Workers-compatible JSON Schema validation (`@cfworker/json-schema`, no `eval`/remote fetch, size/depth/node limits, `#/...` local refs only) | `IMPLEMENTED` + `TESTED` | `apps/gateway/src/guardrails/json-schema.ts` + `m5.guardrails.test.ts` (remote refs, `$dynamicRef`, invalid types, oversized, deep, streaming rejected `400`) + Wrangler dry-run |
| At-most-one repair generation (`502 response_schema_validation_failed` on double failure) | `IMPLEMENTED` + `TESTED` | `m5.guardrails.test.ts` (valid 1st, invalid→repaired, double-invalid 502 with strictly 2 calls, repair provider failure) |
| Atomic M3 accounting for repair calls (upfront `gen1 + repair` reservation, unused release, `settleAndReserveRepair`, idempotency, distinct metering) | `TESTED` + `LIVE_VERIFIED` (local PG16) | `m5.guardrails.test.ts` + `postgres.rls.test.ts` (Groq + Cloudflare Neurons rows, duplicate rejected, gen1 overage blocks repair cleanly) |
| M4 compatibility fix: cache bypass on `response_format` and redacted PII | `IMPLEMENTED` + `TESTED` | `apps/gateway/src/cache.ts` + `m5.guardrails.test.ts` (no unvalidated hit, 0 embedding calls) |

## Known M5 Limitations
- Regex-based PII redaction does not cover free-text person names or postal addresses (₹0 constraint; no secondary LLM/ML NER).
- All client-supplied message contents (`system`, `user`, `assistant`, `tool`) are scanned for `blocked_topics` to prevent role-based bypass.
- Unsupported JSON Schema keywords (`$dynamicRef`, `$recursiveRef`, `$dynamicAnchor`, `$recursiveAnchor`, `$vocabulary`), remote `$ref`/`$id`, schemas exceeding `32 KB`/depth `16`/`500` nodes, and `stream: true` + `json_schema` are rejected with HTTP `400`.
- Requests containing `response_format` conservatively bypass M4 semantic caching.
- Public Neon Free + Cloudflare Hyperdrive deployment and live Cloudflare embedding test remain pending.

## M6–M8 — Not Started
- **M6:** Prompt registry, datasets, evaluations and promotion
- **M7:** Tracing, metrics, dashboard and spend visibility
- **M8:** Refund-resolution reference agent
