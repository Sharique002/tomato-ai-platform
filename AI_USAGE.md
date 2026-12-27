# AI Usage Log — Tomato AI Platform

This file transparently documents how AI engineering assistance was used during the design, implementation, testing, and documentation of Tomato AI.

## Tools Used
- **Antigravity / Gemini coding agent** — interactive pair-programming, architecture analysis, file editing, test execution, and browser-based GitHub Actions verification.

## Scope of Assistance
- **Architecture & design:** Multi-tenant PostgreSQL 16 + `pgvector` schema with `FORCE ROW LEVEL SECURITY` and narrowly scoped `SECURITY DEFINER` helpers; Hono runtime structure across `@tomato-ai/contracts`, `@tomato-ai/providers`, `@tomato-ai/db`, `@tomato-ai/gateway`, and `@tomato-ai/refund-agent`; Cloudflare vs Vercel vs Hybrid deployment evaluation and Neon `BYPASSRLS` audit design.
- **Code generation:** TypeScript implementations for M1–M8 (OpenAI-compatible gateway, routing/retries/circuit breaker/chaos, atomic RPM & token/INR budgets, semantic cache, PII/blocked-topic/JSON Schema/ReDoS guardrails, prompt registry & 4-way evaluation runner, async trace pipeline & dashboard, and decoupled refund-resolution reference agent), SQL migrations `0001`–`0007`, Wrangler configs, Vercel Node.js Function adapters, and benchmark/audit scripts.
- **Debugging & security hardening:** Root-cause fixes for refund-agent HTTP `413` socket teardown, `409` idempotency-key conflicts, IPv6 host URL formatting, nested-field PII redaction, static ReDoS rejection, `PUBLIC EXECUTE` revocation on admin SQL functions, honest partial/unavailable pricing coverage, body-size limits, `x-accel-buffering: no`, and Vercel `waitUntil` context bridging.
- **Testing & verification:** Automated Vitest unit/contract suites, real PostgreSQL 16 RLS/concurrency integration tests, 28-scenario mocked/offline refund-agent evaluation dataset, Wrangler dry-runs, esbuild Vercel entrypoint checks, and reproducible mock-upstream G2 50-concurrent-stream load benchmarking.
- **Documentation & review:** Drafting and updating `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `DEPLOYMENT.md`, `docs/STATUS.md`, and this log.

## Integrity & Human Accountability
- Every test count, migration result, benchmark measurement, dry-run bundle size, and CI run number recorded in documentation matches actual executed command output (no fabricated metrics, URLs, or live results).
- Mocked/offline tests and real-provider / public-deployment checks are strictly distinguished. Credential-blocked items (live Cloudflare/Neon/Vercel deployment) are explicitly reported as blocked rather than simulated.
- No paid services, billing cards, or unnecessary live inference calls were used; development and verification remained within the ₹0 budget.
