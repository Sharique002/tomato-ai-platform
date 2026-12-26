# Tomato AI Platform

OpenAI-compatible LLM gateway for **40 product teams**, built for a **₹0 development budget** using Node.js 22, TypeScript, Hono, Cloudflare Workers, Groq, Cloudflare Workers AI, and PostgreSQL 16 + pgvector (local lab now; Neon Free + Cloudflare Hyperdrive target for remote deployment).

> **Current Phase: Phase 02B — Multi-Tenant Authentication, RLS & Provisioning**
> Per-team API-key authentication (`tmt_<secret>`, SHA-256 hashed), restricted-role PostgreSQL Row-Level Security (`tomato_app`, `FORCE ROW LEVEL SECURITY`), `POST /api/eval/team`, `GET /api/eval/providers`, and team-policy `model: "auto"` resolution are implemented and **verified against the real local PostgreSQL 16 database**.
> **M1 Gate Status: Pending Live Gateway Provider Verification** — live Groq (`openai/gpt-oss-20b`) and Cloudflare Workers AI (`@cf/zai-org/glm-4.7-flash`) end-to-end verification through the authenticated gateway requires local free-tier provider credentials (`RUN_LIVE_PROVIDER_TESTS=true npm run test:live`).

## Repository Structure

```text
.
├── .github/workflows/ci.yml      # GitHub Actions CI (typecheck + unit/contract tests)
├── apps/
│   └── gateway/                  # Hono Cloudflare Worker (@tomato-ai/gateway)
├── docs/
│   └── STATUS.md                 # Exact IMPLEMENTED / TESTED / LIVE_VERIFIED matrix
├── packages/
│   ├── contracts/                # Shared Zod v4 schemas & TS types (@tomato-ai/contracts)
│   ├── db/                       # Migrations, Web Crypto keys, pg/Hyperdrive repo (@tomato-ai/db)
│   └── providers/                # Groq & Cloudflare Workers AI adapters (@tomato-ai/providers)
├── scripts/
│   ├── db-migrate.mjs            # Versioned direct SQL migration runner
│   └── db-provision-app-role.mjs # Idempotent restricted non-owner role provisioning
├── tests/
│   ├── integration/              # Real PostgreSQL 16 RLS tests (`npm run test:pg`)
│   └── live/                     # Opt-in live provider tests (`npm run test:live`)
├── .env.example                  # Redacted local env template (no secrets)
├── ARCHITECTURE.md               # System architecture, RLS, Hyperdrive/Neon & M1–M8 roadmap
├── DEVELOPMENT.md                # Setup, migrations, RLS role, live testing & DB lab preservation
├── vitest.pg.config.ts           # PostgreSQL RLS integration test config
└── vitest.live.config.ts         # Opt-in live provider test config
```

## Quickstart

Requires Node.js `>=22.19.0` (`.node-version` pins `22`) and npm `>=10`.

```bash
npm install
npm run typecheck
npm run test
npm run check:gateway-bundle
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for local database migrations, restricted `tomato_app` setup, Hyperdrive/Neon configuration, and opt-in live provider tests. See [docs/STATUS.md](docs/STATUS.md) for exact M1 verification status.
