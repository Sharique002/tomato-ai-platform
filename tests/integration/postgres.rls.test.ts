import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalTeamResponseSchema,
  SemanticCacheStatsSchema
} from "@tomato-ai/contracts";
import {
  createPostgresEvalRepository,
  createPostgresObservabilityRepository,
  createPostgresPromptRepository,
  createPostgresSemanticCacheRepository,
  createPostgresTeamRepository,
  getUtcMonthPeriodStart,
  hashApiKey,
  withTenantTransaction
} from "@tomato-ai/db";
import { createApp } from "../../apps/gateway/src/app";
import { EvalRunExecutionError, runFourWayEvaluation } from "../../apps/gateway/src/evals/runner";

const appDatabaseUrl = process.env.TEST_APP_DATABASE_URL;
const adminDatabaseUrl = process.env.TEST_ADMIN_DATABASE_URL;
const enabled = Boolean(appDatabaseUrl);

const createdTeamIds: string[] = [];

describe.skipIf(!enabled)("PostgreSQL 16 RLS, concurrency & M3 integration tests", () => {
  afterAll(async () => {
    if (adminDatabaseUrl && createdTeamIds.length > 0) {
      const admin = new pg.Client({ connectionString: adminDatabaseUrl });
      await admin.connect();
      try {
        await admin.query("DELETE FROM teams WHERE id = ANY($1::uuid[])", [
          createdTeamIds
        ]);
      } finally {
        await admin.end();
      }
    }
  });

  it("verifies restricted non-owner role has NOSUPERUSER/NOBYPASSRLS and blocks unauth reads on all tenant tables", async () => {
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    try {
      const roleRes = await pool.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT current_user, r.rolsuper, r.rolbypassrls
         FROM pg_roles r
         WHERE r.rolname = current_user`
      );
      expect(roleRes.rows[0]?.rolsuper).toBe(false);
      expect(roleRes.rows[0]?.rolbypassrls).toBe(false);

      await expect(pool.query("SELECT * FROM schema_migrations")).rejects.toMatchObject({
        code: "42501"
      });
      await expect(
        pool.query("INSERT INTO teams (name) VALUES ('bypass-attempt')")
      ).rejects.toMatchObject({ code: "42501" });

      for (const tbl of [
        "teams",
        "api_keys",
        "api_key_rate_windows",
        "team_usage_periods",
        "usage_ledger",
        "semantic_cache_entries",
        "semantic_cache_stats",
        "prompt_templates",
        "prompt_versions",
        "prompt_deployments",
        "eval_datasets",
        "eval_dataset_cases",
        "eval_runs",
        "eval_results",
        "request_traces",
        "trace_events"
      ]) {
        expect((await pool.query(`SELECT * FROM ${tbl}`)).rowCount).toBe(0);
      }
    } finally {
      await pool.end();
    }
  });

  it("provisions teams via POST /api/eval/team, hashes keys, enforces RLS across pooled reuse, and routes model=auto", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const isCf = String(input).includes("api.cloudflare.com");
      return new Response(
        JSON.stringify({
          id: isCf ? "chatcmpl-pg-cf" : "chatcmpl-pg-groq",
          object: "chat.completion",
          created: 1_766_750_000,
          model: String(body.model),
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "integration ok" },
              finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 5,
            completion_tokens: 2,
            total_tokens: 7,
            ...(isCf ? { neurons: 2.25 } : {})
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const app = createApp({ fetchImpl: fetchMock });
    const env = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.1.0",
      ENABLE_EVAL_ENDPOINTS: "true",
      DATABASE_URL: appDatabaseUrl!,
      GROQ_API_KEY: "gsk_mock_integration_key_1234",
      CLOUDFLARE_ACCOUNT_ID: "acct-mock-int",
      CLOUDFLARE_API_TOKEN: "cf_mock_integration_token_1234"
    };

    const resA = await app.request(
      "/api/eval/team",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          rpm: 120,
          budget_inr: 750.25,
          blocked_topics: ["politics", "medical"]
        })
      },
      env
    );
    expect(resA.status).toBe(201);
    const jsonA = EvalTeamResponseSchema.parse(await resA.json());
    expect(Object.keys(jsonA)).toEqual(["api_key"]);

    const teamB = await repo.provisionTeam({
      name: "pg-rls-team-b",
      rpmLimit: 30,
      budgetInr: 100,
      defaultProvider: "cloudflare-workers-ai",
      routingPolicy: "cheapest"
    });
    createdTeamIds.push(teamB.teamId);

    const hashA = await hashApiKey(jsonA.api_key);
    const authA = await repo.authenticateApiKeyHash(hashA);
    expect(authA.status).toBe("authenticated");
    if (authA.status !== "authenticated") throw new Error("Expected Team A auth");
    createdTeamIds.push(authA.teamId);
    expect(authA.keyRpmLimit).toBe(120);
    expect(authA.policy.budgetInr).toBe("750.2500");
    expect(authA.policy.blockedTopics).toEqual(["politics", "medical"]);

    if (adminDatabaseUrl) {
      const admin = new pg.Client({ connectionString: adminDatabaseUrl });
      await admin.connect();
      try {
        const stored = await admin.query<{ key_hash: string; key_prefix: string; rpm_limit: number }>(
          "SELECT key_hash, key_prefix, rpm_limit FROM api_keys WHERE team_id = $1",
          [authA.teamId]
        );
        expect(stored.rows[0]?.key_hash).toBe(hashA);
        expect(stored.rows[0]?.key_hash).not.toContain(jsonA.api_key);
        expect(stored.rows[0]?.rpm_limit).toBe(120);
      } finally {
        await admin.end();
      }
    }

    const gwResA = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${jsonA.api_key}` },
        body: JSON.stringify({ model: "auto", team_id: teamB.teamId, messages: [{ role: "user", content: "hi" }] })
      },
      env
    );
    expect(gwResA.status).toBe(200);
    expect(gwResA.headers.get("x-tomato-provider")).toBe("groq");
    expect(gwResA.headers.get("x-tomato-routing-mode")).toBe("team_policy");
    expect(ChatCompletionResponseSchema.safeParse(await gwResA.json()).success).toBe(true);

    const gwResB = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamB.apiKey}` },
        body: JSON.stringify({ model: "unrecognized-alias", messages: [{ role: "user", content: "hi" }] })
      },
      env
    );
    expect(gwResB.status).toBe(200);
    expect(gwResB.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(gwResB.headers.get("x-tomato-routing-mode")).toBe("team_policy");

    // Verify cross-tenant RLS across ALL 5 tenant-owned tables on a single pooled connection
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    const client = await pool.connect();
    try {
      await withTenantTransaction(client, authA.teamId, async (tx) => {
        expect((await tx.query<{ id: string }>("SELECT id FROM teams")).rows.map((r) => r.id)).toEqual([authA.teamId]);
        expect((await tx.query<{ team_id: string }>("SELECT team_id FROM api_keys")).rows.map((r) => r.team_id)).toEqual([authA.teamId]);
        expect((await tx.query<{ team_id: string }>("SELECT team_id FROM api_key_rate_windows")).rows.every((r) => r.team_id === authA.teamId)).toBe(true);
        expect((await tx.query<{ team_id: string }>("SELECT team_id FROM team_usage_periods")).rows.every((r) => r.team_id === authA.teamId)).toBe(true);
        expect((await tx.query<{ team_id: string }>("SELECT team_id FROM usage_ledger")).rows.every((r) => r.team_id === authA.teamId)).toBe(true);

        expect((await tx.query("UPDATE teams SET name = 'hijacked' WHERE id = $1", [teamB.teamId])).rowCount).toBe(0);
        expect((await tx.query("UPDATE api_keys SET active = FALSE, revoked_at = NOW() WHERE team_id = $1", [teamB.teamId])).rowCount).toBe(0);
        await expect(
          tx.query(
            `INSERT INTO usage_ledger (request_id, team_id, api_key_id, period_start, status)
             VALUES ('spoof', $1, $2, '2026-12-01'::date, 'reserved')`,
            [teamB.teamId, teamB.apiKeyId]
          )
        ).rejects.toMatchObject({ code: "42501" });
      });

      const settingRes = await client.query<{ val: string | null }>(
        "SELECT current_setting('app.current_team_id', true) AS val"
      );
      expect(settingRes.rows[0]?.val || "").toBe("");
      expect((await client.query("SELECT id FROM usage_ledger")).rowCount).toBe(0);

      await withTenantTransaction(client, teamB.teamId, async (tx) => {
        const ledgerRows = await tx.query<{
          team_id: string;
          provider_metering: { neurons?: number } | null;
        }>("SELECT team_id, provider_metering FROM usage_ledger");
        expect(ledgerRows.rows).toHaveLength(1);
        expect(ledgerRows.rows[0]?.team_id).toBe(teamB.teamId);
        expect(ledgerRows.rows[0]?.provider_metering?.neurons).toBe(2.25);
      });
    } finally {
      client.release();
      await pool.end();
    }

    expect(await repo.revokeApiKey(authA.teamId, teamB.apiKeyId)).toBe(false);
    expect(await repo.revokeApiKey(authA.teamId, authA.apiKeyId)).toBe(true);
    const afterRevoke = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${jsonA.api_key}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      env
    );
    expect(afterRevoke.status).toBe(401);
    expect(((await afterRevoke.json()) as { error: { code: string } }).error.code).toBe("revoked_api_key");
  });

  it("enforces atomic RPM, token budget, and INR spend reservations under real concurrent PostgreSQL requests", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const nowMs = 1_766_755_200_000;

    // Concurrent RPM boundary: limit=1, 2 simultaneous requests -> strictly 1 allowed, 1 rejected
    const rpmTeam = await repo.provisionTeam({ name: "pg-rpm-race", rpmLimit: 1, keyRpmLimit: 1 });
    createdTeamIds.push(rpmTeam.teamId);

    const [rpm1, rpm2] = await Promise.all([
      repo.consumeApiKeyRpm(rpmTeam.teamId, rpmTeam.apiKeyId, 1, nowMs),
      repo.consumeApiKeyRpm(rpmTeam.teamId, rpmTeam.apiKeyId, 1, nowMs)
    ]);
    expect([rpm1.allowed, rpm2.allowed].filter(Boolean)).toHaveLength(1);
    expect([rpm1.allowed, rpm2.allowed].filter((x) => !x)).toHaveLength(1);

    // Next minute window resets cleanly
    const afterReset = await repo.consumeApiKeyRpm(rpmTeam.teamId, rpmTeam.apiKeyId, 1, nowMs + 60_000);
    expect(afterReset.allowed).toBe(true);

    // Concurrent token budget reservation: budget=100, 2 simultaneous reservations of 60 -> strictly 1 allowed
    const tokTeam = await repo.provisionTeam({ name: "pg-tok-race", tokenBudget: 100, budgetInr: 100 });
    createdTeamIds.push(tokTeam.teamId);

    const [tok1, tok2] = await Promise.all([
      repo.reserveTeamBudget({
        teamId: tokTeam.teamId,
        apiKeyId: tokTeam.apiKeyId,
        requestId: "tok-race-1",
        stream: false,
        reserveTokens: 60,
        reserveCostInr: "0.000000",
        enforceInr: false,
        nowMs
      }),
      repo.reserveTeamBudget({
        teamId: tokTeam.teamId,
        apiKeyId: tokTeam.apiKeyId,
        requestId: "tok-race-2",
        stream: false,
        reserveTokens: 60,
        reserveCostInr: "0.000000",
        enforceInr: false,
        nowMs
      })
    ]);
    expect([tok1.allowed, tok2.allowed].filter(Boolean)).toHaveLength(1);
    const rejectedTok = !tok1.allowed ? tok1 : !tok2.allowed ? tok2 : undefined;
    expect(rejectedTok?.reason).toBe("team_token_budget_exceeded");

    // Reconcile the winning reservation -> tokens_reserved returns to 0, tokens_used records actual 42
    const winnerTok = tok1.allowed ? tok1 : tok2.allowed ? tok2 : undefined;
    expect(
      await repo.settleUsage({
        teamId: tokTeam.teamId,
        ledgerId: winnerTok!.ledgerId,
        outcome: "completed",
        provider: "groq",
        model: "openai/gpt-oss-20b",
        inputTokens: 20,
        outputTokens: 22,
        totalTokens: 42
      })
    ).toBe(true);
    const tokPeriod = await repo.getUsagePeriod(tokTeam.teamId, winnerTok!.periodStart);
    expect(tokPeriod?.tokensUsed).toBe(42);
    expect(tokPeriod?.tokensReserved).toBe(0);

    // Concurrent INR spend reservation: budget=1.0000, 2 simultaneous reservations of 0.600000 -> strictly 1 allowed
    const inrTeam = await repo.provisionTeam({ name: "pg-inr-race", tokenBudget: 100_000, budgetInr: 1.0 });
    createdTeamIds.push(inrTeam.teamId);

    const [inr1, inr2] = await Promise.all([
      repo.reserveTeamBudget({
        teamId: inrTeam.teamId,
        apiKeyId: inrTeam.apiKeyId,
        requestId: "inr-race-1",
        stream: false,
        reserveTokens: 10,
        reserveCostInr: "0.600000",
        enforceInr: true,
        pricingSource: "pg-test-fixture",
        pricingEffectiveDate: "2026-12-26",
        exchangeRateUsdToInr: "84.0000",
        nowMs
      }),
      repo.reserveTeamBudget({
        teamId: inrTeam.teamId,
        apiKeyId: inrTeam.apiKeyId,
        requestId: "inr-race-2",
        stream: false,
        reserveTokens: 10,
        reserveCostInr: "0.600000",
        enforceInr: true,
        pricingSource: "pg-test-fixture",
        pricingEffectiveDate: "2026-12-26",
        exchangeRateUsdToInr: "84.0000",
        nowMs
      })
    ]);
    expect([inr1.allowed, inr2.allowed].filter(Boolean)).toHaveLength(1);
    const rejectedInr = !inr1.allowed ? inr1 : !inr2.allowed ? inr2 : undefined;
    expect(rejectedInr?.reason).toBe("team_spend_budget_exceeded");

    // Failed settlement releases INR reservation completely
    const winnerInr = inr1.allowed ? inr1 : inr2.allowed ? inr2 : undefined;
    await repo.settleUsage({
      teamId: inrTeam.teamId,
      ledgerId: winnerInr!.ledgerId,
      outcome: "failed",
      provider: "groq",
      errorCode: "provider_timeout"
    });
    const inrPeriod = await repo.getUsagePeriod(inrTeam.teamId, winnerInr!.periodStart);
    expect(inrPeriod?.spendReservedInr).toBe("0.000000");
    expect(inrPeriod?.spendInr).toBe("0.000000");
  });

  it("Phase 04.1: persists estimated usage on unavailable completion, reconciles overages, prevents double-settle, and honors ENFORCE_INR_BUDGET=false", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const nowMs = 1_766_755_200_000;

    // 1. Unavailable completion keeps actuals NULL, charges estimated_tokens_used & estimated_spend_inr
    const estTeam = await repo.provisionTeam({
      name: "pg-est-usage",
      tokenBudget: 80,
      budgetInr: 1.0
    });
    createdTeamIds.push(estTeam.teamId);

    const resv = await repo.reserveTeamBudget({
      teamId: estTeam.teamId,
      apiKeyId: estTeam.apiKeyId,
      requestId: "est-req-1",
      stream: true,
      reserveTokens: 50,
      reserveCostInr: "0.400000",
      enforceInr: true,
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-26",
      exchangeRateUsdToInr: "84.0000",
      nowMs
    });
    expect(resv.allowed).toBe(true);
    if (!resv.allowed) return;

    // Concurrent double-settlement MUST settle strictly once ([true, false])
    const [s1, s2] = await Promise.all([
      repo.settleUsage({
        teamId: estTeam.teamId,
        ledgerId: resv.ledgerId,
        outcome: "completed_usage_unavailable",
        provider: "groq",
        model: "openai/gpt-oss-20b"
      }),
      repo.settleUsage({
        teamId: estTeam.teamId,
        ledgerId: resv.ledgerId,
        outcome: "completed_usage_unavailable",
        provider: "groq",
        model: "openai/gpt-oss-20b"
      })
    ]);
    expect([s1, s2].filter(Boolean)).toHaveLength(1);

    const period = await repo.getUsagePeriod(estTeam.teamId, resv.periodStart);
    expect(period?.tokensUsed).toBe(0);
    expect(period?.estimatedTokensUsed).toBe(50);
    expect(period?.tokensReserved).toBe(0);
    expect(period?.spendInr).toBe("0.000000");
    expect(period?.estimatedSpendInr).toBe("0.400000");
    expect(period?.spendReservedInr).toBe("0.000000");

    const ledgerRow = (await repo.listUsageLedger(estTeam.teamId))[0]!;
    expect(ledgerRow.status).toBe("completed_usage_unavailable");
    expect(ledgerRow.accountingSource).toBe("reservation_estimate");
    expect(ledgerRow.usageAvailable).toBe(false);
    expect(ledgerRow.inputTokens).toBeNull();
    expect(ledgerRow.outputTokens).toBeNull();
    expect(ledgerRow.totalTokens).toBeNull();
    expect(ledgerRow.estimatedCostInr).toBeNull();
    expect(ledgerRow.estimatedTokens).toBe(50);
    expect(ledgerRow.estimatedUsageCostInr).toBe("0.400000");

    // Estimated tokens count against monthly token budget (50 used + 40 new > 80)
    const blocked = await repo.reserveTeamBudget({
      teamId: estTeam.teamId,
      apiKeyId: estTeam.apiKeyId,
      requestId: "est-req-2",
      stream: false,
      reserveTokens: 40,
      reserveCostInr: "0.100000",
      enforceInr: false,
      nowMs
    });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.reason).toBe("team_token_budget_exceeded");
    }

    // 2. Overage reconciliation recorded explicitly
    const overTeam = await repo.provisionTeam({ name: "pg-overage", tokenBudget: 500, budgetInr: 10 });
    createdTeamIds.push(overTeam.teamId);
    const overResv = await repo.reserveTeamBudget({
      teamId: overTeam.teamId,
      apiKeyId: overTeam.apiKeyId,
      requestId: "over-req-1",
      stream: false,
      reserveTokens: 20,
      reserveCostInr: "0.010000",
      enforceInr: true,
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-26",
      exchangeRateUsdToInr: "84.0000",
      nowMs
    });
    expect(overResv.allowed).toBe(true);
    if (!overResv.allowed) return;
    await repo.settleUsage({
      teamId: overTeam.teamId,
      ledgerId: overResv.ledgerId,
      outcome: "completed",
      provider: "groq",
      model: "openai/gpt-oss-20b",
      inputTokens: 30,
      outputTokens: 40,
      totalTokens: 70,
      estimatedCostInr: "0.025000"
    });
    const overRow = (await repo.listUsageLedger(overTeam.teamId))[0]!;
    expect(overRow.accountingSource).toBe("provider_reported");
    expect(overRow.overageTokens).toBe(50);
    expect(overRow.overageCostInr).toBe("0.015000");

    // 3. ENFORCE_INR_BUDGET=false with valid pricing profiles allows request through real PG
    const toggleTeam = await repo.provisionTeam({ name: "pg-inr-toggle", tokenBudget: 5000, budgetInr: 0.0001 });
    createdTeamIds.push(toggleTeam.teamId);
    const app = createApp({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-toggle",
            object: "chat.completion",
            created: 1_766_755_200,
            model: "openai/gpt-oss-20b",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    });
    const pricingEnv = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.1.0",
      DATABASE_URL: appDatabaseUrl!,
      GROQ_API_KEY: "gsk_mock_toggle_key_1234",
      PROVIDER_COST_PROFILES_JSON: JSON.stringify([
        {
          provider: "groq",
          model: "openai/gpt-oss-20b",
          inputCostPerMillionUsd: 1.0,
          outputCostPerMillionUsd: 2.0,
          source: "pg-test-fixture",
          lastVerified: "2026-12-26"
        }
      ]),
      USD_TO_INR_RATE: "84",
      ENFORCE_INR_BUDGET: "false",
      SEMANTIC_CACHE_ENABLED: "false"
    };
    const allowedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${toggleTeam.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", max_completion_tokens: 50, messages: [{ role: "user", content: "hi" }] })
      },
      pricingEnv
    );
    expect(allowedRes.status).toBe(200);
    const blockedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${toggleTeam.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", max_completion_tokens: 50, messages: [{ role: "user", content: "hi" }] })
      },
      { ...pricingEnv, ENFORCE_INR_BUDGET: "true" }
    );
    expect(blockedRes.status).toBe(429);
  });

  it("enforces FORCE RLS, exact cosine similarity, TTL expiry, stats, and M3 budget skip on semantic cache via tomato_app", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const cacheRepo = createPostgresSemanticCacheRepository(appDatabaseUrl!);

    const teamA = await repo.provisionTeam({ name: "pg-cache-a", defaultProvider: "groq", tokenBudget: 5000 });
    const teamB = await repo.provisionTeam({ name: "pg-cache-b", defaultProvider: "groq", tokenBudget: 5000 });
    createdTeamIds.push(teamA.teamId, teamB.teamId);

    const vecAtCosine = (cosSim: number): number[] => {
      const vec = new Array<number>(384).fill(0);
      vec[0] = cosSim;
      vec[1] = Math.sqrt(Math.max(0, 1 - cosSim * cosSim));
      return vec;
    };

    const vecMap = new Map<string, number[]>([
      ["What is Tomato AI?", vecAtCosine(1.0)],
      ["Explain Tomato AI briefly", vecAtCosine(0.95)],
      ["Unrelated billing question", vecAtCosine(0.2)]
    ]);

    let chatCalls = 0;
    const app = createApp({
      clock: () => nowMs,
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (String(input).includes("/ai/v1/embeddings")) {
          const vec = vecMap.get(String(body.input)) ?? vecAtCosine(0.0);
          return new Response(
            JSON.stringify({
              object: "list",
              model: "@cf/baai/bge-small-en-v1.5",
              data: [{ object: "embedding", index: 0, embedding: vec }],
              usage: { prompt_tokens: 3, total_tokens: 3 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        chatCalls += 1;
        return new Response(
          JSON.stringify({
            id: `chatcmpl-pg-cache-${chatCalls}`,
            object: "chat.completion",
            created: 1_766_760_000,
            model: String(body.model),
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Cached gateway explanation." },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    });

    let nowMs = 1_766_760_000_000;
    const env = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.1.0",
      DATABASE_URL: appDatabaseUrl!,
      GROQ_API_KEY: "gsk_mock_pg_cache_1234",
      CLOUDFLARE_ACCOUNT_ID: "acct-pg-cache",
      CLOUDFLARE_API_TOKEN: "cf_mock_pg_cache_1234",
      SEMANTIC_CACHE_ENABLED: "true",
      SEMANTIC_CACHE_SIMILARITY_THRESHOLD: "0.92",
      SEMANTIC_CACHE_TTL_SECONDS: "60"
    };

    // 1. Team A initial request -> MISS -> writes 384-d entry
    const res1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "What is Tomato AI?" }] })
      },
      env
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(1);

    // 2. Team A semantically similar (non-identical 384-d, cos=0.95 >= 0.92) -> HIT, no M3 budget charge
    nowMs += 2_000;
    const res2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "Explain Tomato AI briefly" }] })
      },
      env
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-tomato-cache")).toBe("HIT");
    const json2 = ChatCompletionResponseSchema.parse(await res2.json());
    expect(json2.id).toMatch(/^chatcmpl_cache_/);
    expect(json2.usage).toBeUndefined();
    expect(chatCalls).toBe(1);

    const periodA = await repo.getUsagePeriod(teamA.teamId, getUtcMonthPeriodStart(nowMs));
    expect(periodA?.tokensUsed).toBe(15);
    expect(periodA?.tokensReserved).toBe(0);

    // 3. Team A below threshold (cos=0.2) -> MISS
    nowMs += 1_000;
    const resLow = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "Unrelated billing question" }] })
      },
      env
    );
    expect(resLow.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(2);

    // 4. Team B identical vector -> MISS (cannot read Team A cache entry)
    const resB = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamB.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "What is Tomato AI?" }] })
      },
      env
    );
    expect(resB.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(3);

    // 5. Verify raw PG RLS & pooled connection reset on semantic_cache_entries and semantic_cache_stats
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    const client = await pool.connect();
    try {
      await withTenantTransaction(client, teamA.teamId, async (tx) => {
        const rows = await tx.query<{ team_id: string; hit_count: number; last_hit_at: Date | null }>(
          "SELECT team_id, hit_count, last_hit_at FROM semantic_cache_entries"
        );
        expect(rows.rows.length).toBe(2);
        expect(rows.rows.every((r) => r.team_id === teamA.teamId)).toBe(true);
        expect(rows.rows.some((r) => r.hit_count === 1 && r.last_hit_at !== null)).toBe(true);

        const statsRows = await tx.query<{ team_id: string }>("SELECT team_id FROM semantic_cache_stats");
        expect(statsRows.rows.map((r) => r.team_id)).toEqual([teamA.teamId]);

        await expect(
          tx.query(
            `INSERT INTO semantic_cache_entries (
               team_id, context_fingerprint, query_hash, embedding, cached_response, provider, model, expires_at
             ) VALUES ($1, $2, $3, $4::vector, '{}'::jsonb, 'groq', 'openai/gpt-oss-20b', NOW() + interval '5 minutes')`,
            [
              teamB.teamId,
              await hashApiKey("spoof-ctx"),
              await hashApiKey("spoof-q"),
              `[${vecAtCosine(1.0).join(",")}]`
            ]
          )
        ).rejects.toMatchObject({ code: "42501" });
      });

      // After COMMIT on pooled connection, context is cleared
      expect((await client.query("SELECT id FROM semantic_cache_entries")).rowCount).toBe(0);
      expect((await client.query("SELECT team_id FROM semantic_cache_stats")).rowCount).toBe(0);
    } finally {
      client.release();
      await pool.end();
    }

    // 6. Verify TTL expiry via direct repository lookup
    const expCtx = await hashApiKey("exp-ctx");
    const expQ = await hashApiKey("exp-q");
    await cacheRepo.store({
      teamId: teamA.teamId,
      contextFingerprint: expCtx,
      queryHash: expQ,
      embedding: vecAtCosine(1.0),
      cachedResponse: {
        object: "chat.completion",
        model: "openai/gpt-oss-20b",
        choices: [{ index: 0, message: { role: "assistant", content: "temp" }, finish_reason: "stop" }]
      },
      provider: "groq",
      model: "openai/gpt-oss-20b",
      ttlSeconds: 1,
      nowMs
    });
    const beforeExp = await cacheRepo.lookup({
      teamId: teamA.teamId,
      contextFingerprint: expCtx,
      embedding: vecAtCosine(1.0),
      similarityThreshold: 0.92,
      nowMs: nowMs + 500
    });
    expect(beforeExp.hit).toBe(true);
    const afterExp = await cacheRepo.lookup({
      teamId: teamA.teamId,
      contextFingerprint: expCtx,
      embedding: vecAtCosine(1.0),
      similarityThreshold: 0.92,
      nowMs: nowMs + 2_000
    });
    expect(afterExp.hit).toBe(false);

    // 7. Team-scoped GET /api/cache/stats
    const statsResA = await app.request(
      "/api/cache/stats",
      { headers: { authorization: `Bearer ${teamA.apiKey}` } },
      env
    );
    expect(statsResA.status).toBe(200);
    const statsA = SemanticCacheStatsSchema.parse(await statsResA.json());
    expect(statsA.team_id).toBe(teamA.teamId);
    expect(statsA.hits).toBe(1);
    expect(statsA.misses).toBe(2);
    expect(statsA.writes).toBe(2);
    expect(statsA.hit_rate).toBeCloseTo(1 / 3, 6);

    const statsResB = await app.request(
      "/api/cache/stats",
      { headers: { authorization: `Bearer ${teamB.apiKey}` } },
      env
    );
    const statsB = SemanticCacheStatsSchema.parse(await statsResB.json());
    expect(statsB.team_id).toBe(teamB.teamId);
    expect(statsB.hits).toBe(0);
    expect(statsB.misses).toBe(1);
    expect(statsB.writes).toBe(1);
    expect(statsB.hit_rate).toBe(0);
  });

  it("M5: enforces blocked_topics with zero reservations and atomically settles + reserves repair on PostgreSQL 16 via tomato_app", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const nowMs = 1_766_770_000_000;

    // 1. Blocked topic creates zero ledger rows and zero provider/embedding calls
    const blockedTeam = await repo.provisionTeam({
      name: "pg-m5-blocked",
      blockedTopics: ["medical advice"],
      tokenBudget: 5000,
      budgetInr: 50
    });
    createdTeamIds.push(blockedTeam.teamId);
    const blockedFetch = vi.fn<typeof fetch>();
    const appBlocked = createApp({ fetchImpl: blockedFetch });
    const blockedRes = await appBlocked.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${blockedTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Please give medical advice." }] })
      },
      {
        ENVIRONMENT: "test",
        SERVICE_VERSION: "0.1.0",
        DATABASE_URL: appDatabaseUrl!,
        GROQ_API_KEY: "gsk_mock_m5_pg_1234",
        CLOUDFLARE_ACCOUNT_ID: "acct-m5-pg",
        CLOUDFLARE_API_TOKEN: "cf_mock_m5_pg_1234",
        SEMANTIC_CACHE_ENABLED: "true"
      }
    );
    expect(blockedRes.status).toBe(403);
    expect(blockedFetch).not.toHaveBeenCalled();
    expect(await repo.listUsageLedger(blockedTeam.teamId)).toHaveLength(0);

    // 2. Atomic settleAndReserveRepair across Groq -> Cloudflare Neurons metering
    const repTeam = await repo.provisionTeam({
      name: "pg-m5-repair",
      tokenBudget: 5000,
      budgetInr: 100
    });
    createdTeamIds.push(repTeam.teamId);

    const r1 = await repo.reserveTeamBudget({
      teamId: repTeam.teamId,
      apiKeyId: repTeam.apiKeyId,
      requestId: "pg-rep-1",
      stream: false,
      reserveTokens: 400,
      reserveCostInr: "0.050000",
      enforceInr: true,
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-26",
      exchangeRateUsdToInr: "84.0000",
      nowMs
    });
    expect(r1.allowed).toBe(true);
    if (!r1.allowed) return;

    const split = await repo.settleAndReserveRepair({
      teamId: repTeam.teamId,
      apiKeyId: repTeam.apiKeyId,
      gen1Settlement: {
        teamId: repTeam.teamId,
        ledgerId: r1.ledgerId,
        outcome: "completed",
        provider: "groq",
        model: "openai/gpt-oss-20b",
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        estimatedCostInr: "0.002000"
      },
      repairRequestId: "pg-rep-1:repair",
      repairReserveTokens: 200,
      repairReserveCostInr: "0.025000",
      enforceInr: true,
      repairPricingSource: "pg-test-fixture",
      repairPricingEffectiveDate: "2026-12-26",
      repairExchangeRateUsdToInr: "84.0000"
    });
    expect(split.allowed).toBe(true);
    if (!split.allowed) return;

    // Duplicate settleAndReserveRepair is idempotent (rejected as already settled)
    const dupSplit = await repo.settleAndReserveRepair({
      teamId: repTeam.teamId,
      apiKeyId: repTeam.apiKeyId,
      gen1Settlement: {
        teamId: repTeam.teamId,
        ledgerId: r1.ledgerId,
        outcome: "completed",
        provider: "groq",
        model: "openai/gpt-oss-20b",
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        estimatedCostInr: "0.002000"
      },
      repairRequestId: "pg-rep-1:repair-dup",
      repairReserveTokens: 200,
      repairReserveCostInr: "0.025000",
      enforceInr: true
    });
    expect(dupSplit.settled).toBe(false);
    expect(dupSplit.allowed).toBe(false);

    await repo.settleUsage({
      teamId: repTeam.teamId,
      ledgerId: split.repairLedgerId,
      outcome: "completed",
      provider: "cloudflare-workers-ai",
      model: "@cf/zai-org/glm-4.7-flash",
      inputTokens: 30,
      outputTokens: 10,
      totalTokens: 40,
      estimatedCostInr: "0.003000",
      providerMetering: { neurons: 1.5 }
    });

    const period = await repo.getUsagePeriod(repTeam.teamId, getUtcMonthPeriodStart(nowMs));
    expect(period?.tokensUsed).toBe(60);
    expect(period?.tokensReserved).toBe(0);
    expect(period?.spendInr).toBe("0.005000");

    const rows = await repo.listUsageLedger(repTeam.teamId);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.requestId === "pg-rep-1")?.provider).toBe("groq");
    expect(rows.find((r) => r.requestId === "pg-rep-1:repair")?.providerMetering?.neurons).toBe(1.5);

    // 3. Gen1 overage prevents repair reservation while keeping gen1 usage recorded
    const overTeam = await repo.provisionTeam({ name: "pg-m5-over", tokenBudget: 500, budgetInr: 100 });
    createdTeamIds.push(overTeam.teamId);
    const overInit = await repo.reserveTeamBudget({
      teamId: overTeam.teamId,
      apiKeyId: overTeam.apiKeyId,
      requestId: "pg-over-rep",
      stream: false,
      reserveTokens: 300,
      reserveCostInr: "0.000000",
      enforceInr: false,
      nowMs
    });
    expect(overInit.allowed).toBe(true);
    if (!overInit.allowed) return;
    const blockedRepair = await repo.settleAndReserveRepair({
      teamId: overTeam.teamId,
      apiKeyId: overTeam.apiKeyId,
      gen1Settlement: {
        teamId: overTeam.teamId,
        ledgerId: overInit.ledgerId,
        outcome: "completed",
        provider: "groq",
        model: "openai/gpt-oss-20b",
        inputTokens: 250,
        outputTokens: 150,
        totalTokens: 400
      },
      repairRequestId: "pg-over-rep:repair",
      repairReserveTokens: 200,
      repairReserveCostInr: "0.000000",
      enforceInr: false
    });
    expect(blockedRepair.settled).toBe(true);
    expect(blockedRepair.allowed).toBe(false);
    if (!blockedRepair.allowed) {
      expect(blockedRepair.reason).toBe("team_token_budget_exceeded");
    }
    const overPeriod = await repo.getUsagePeriod(overTeam.teamId, getUtcMonthPeriodStart(nowMs));
    expect(overPeriod?.tokensUsed).toBe(400);
    expect(overPeriod?.tokensReserved).toBe(0);
    expect(await repo.listUsageLedger(overTeam.teamId)).toHaveLength(1);
  });

  it("M6: enforces FORCE RLS, prompt_versions immutability, transactional promotion, cross-team denial, and 4-way eval persistence via tomato_app", async () => {
    const teamRepo = createPostgresTeamRepository(appDatabaseUrl!);
    const promptRepo = createPostgresPromptRepository(appDatabaseUrl!);
    const evalRepo = createPostgresEvalRepository(appDatabaseUrl!);

    const teamA = await teamRepo.provisionTeam({ name: "pg-m6-a", defaultProvider: "groq", tokenBudget: 20_000 });
    const teamB = await teamRepo.provisionTeam({ name: "pg-m6-b", defaultProvider: "groq", tokenBudget: 20_000 });
    createdTeamIds.push(teamA.teamId, teamB.teamId);

    const app = createApp({
      evalMockRunner: async (input) => ({
        outputText: input.promptVersion === 2 ? "refund approved" : "pending",
        latencyMs: input.model.includes("groq") ? 100 : 160,
        provider: input.model.includes("groq") ? "groq" : "cloudflare-workers-ai",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15
      }),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> };
        return new Response(
          JSON.stringify({
            id: "chatcmpl-pg-m6",
            object: "chat.completion",
            created: 1_766_800_000,
            model: body.model,
            choices: [{ index: 0, message: { role: "assistant", content: body.messages[0]?.content ?? "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    });

    const env = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.1.0",
      DATABASE_URL: appDatabaseUrl!,
      GROQ_API_KEY: "gsk_mock_pg_m6_1234",
      CLOUDFLARE_ACCOUNT_ID: "acct-pg-m6",
      CLOUDFLARE_API_TOKEN: "cf_mock_pg_m6_1234",
      SEMANTIC_CACHE_ENABLED: "false"
    };

    // 1. Create prompt v1 + v2 for Team A
    const c1 = await app.request("/api/prompts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        name: "refund_pg",
        system_template: "SYS_PG_V1",
        user_template: "Order {{id}}",
        variable_schema: { id: { type: "string", required: true } }
      })
    }, env);
    expect(c1.status).toBe(201);
    const v1Created = (await c1.json()) as { version: { id: string; version: number } };

    const c2 = await app.request("/api/prompts/refund_pg/versions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        system_template: "SYS_PG_V2",
        user_template: "Order {{id}}",
        variable_schema: { id: { type: "string", required: true } }
      })
    }, env);
    expect(c2.status).toBe(201);

    // 2. Verify prompt_versions immutability enforced by BOTH grants AND trigger via tomato_app
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    const client = await pool.connect();
    try {
      await withTenantTransaction(client, teamA.teamId, async (tx) => {
        await expect(
          tx.query("UPDATE prompt_versions SET system_template = 'tampered' WHERE id = $1", [v1Created.version.id])
        ).rejects.toMatchObject({ code: "42501" });
      });

      // Verify Team B sees 0 rows across all M6 tables on the reused pooled connection
      await withTenantTransaction(client, teamB.teamId, async (tx) => {
        for (const tbl of ["prompt_templates", "prompt_versions", "prompt_deployments"]) {
          expect((await tx.query(`SELECT * FROM ${tbl}`)).rowCount).toBe(0);
        }
      });
      // After COMMIT, context cleared
      expect((await client.query("SELECT * FROM prompt_templates")).rowCount).toBe(0);
    } finally {
      client.release();
      await pool.end();
    }

    // 3. Promote v2 transactionally and verify chat invocation switches from v1 -> v2
    const inv1 = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", prompt: { name: "refund_pg", variables: { id: "100" } } })
    }, env);
    expect(inv1.headers.get("x-tomato-prompt-version")).toBe("1");
    expect(((await inv1.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe("SYS_PG_V1");

    const promo = await app.request("/api/prompts/refund_pg/promote", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ version: 2 })
    }, env);
    expect(promo.status).toBe(200);

    const inv2 = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", prompt: { name: "refund_pg", variables: { id: "101" } } })
    }, env);
    expect(inv2.headers.get("x-tomato-prompt-version")).toBe("2");
    expect(((await inv2.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe("SYS_PG_V2");

    // 4. Team A runs 4-way eval persisted in PG16; Team B cannot read it via API or repo
    const ds = await evalRepo.createDataset({ teamId: teamA.teamId, name: "pg-ds", description: "", metadata: {} });
    await evalRepo.addDatasetCases(teamA.teamId, ds.id, [
      { case_key: "c1", rule: "exact_normalized", variables: { id: "1" }, expected_output: "refund approved", metadata: {} }
    ]);
    const evalRunRes = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ dataset_id: ds.id, prompt_name: "refund_pg", version_a: 1, version_b: 2 })
    }, env);
    expect(evalRunRes.status).toBe(201);
    const evalRunId = ((await evalRunRes.json()) as { run: { id: string } }).run.id;

    expect(await evalRepo.getRunWithResults(teamB.teamId, evalRunId)).toBeNull();
    expect(await promptRepo.getPromptByName(teamB.teamId, "refund_pg")).toBeNull();
    expect((await app.request(`/api/eval/runs/${evalRunId}`, { headers: { authorization: `Bearer ${teamB.apiKey}` } }, env)).status).toBe(404);
    const teamARun = await evalRepo.getRunWithResults(teamA.teamId, evalRunId);
    expect(teamARun?.results).toHaveLength(4);
    expect(teamARun?.run.summary.combinations?.find((c) => c.combination_key === "C")?.accuracy_pct).toBe(100);
    expect(teamARun?.run.summary.combinations?.find((c) => c.combination_key === "A")?.accuracy_pct).toBe(0);

    // 5. M6.1: Verify immutability TRIGGER itself via authorized owner connection (SQLSTATE 55000)
    if (adminDatabaseUrl) {
      const admin = new pg.Client({ connectionString: adminDatabaseUrl });
      await admin.connect();
      try {
        await expect(
          admin.query("UPDATE prompt_versions SET system_template = 'trigger-tampered' WHERE id = $1", [v1Created.version.id])
        ).rejects.toMatchObject({ code: "55000" });
        const verifyRow = await admin.query<{ system_template: string }>(
          "SELECT system_template FROM prompt_versions WHERE id = $1",
          [v1Created.version.id]
        );
        expect(verifyRow.rows[0]?.system_template).toBe("SYS_PG_V1");
      } finally {
        await admin.end();
      }
    }

    // 6. M6.1: Transactional & concurrent 50-case dataset limit via tomato_app
    const dsLimit = await evalRepo.createDataset({ teamId: teamA.teamId, name: "pg-limit-50", description: "", metadata: {} });
    const makePgCases = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        case_key: `${prefix}_${i + 1}`,
        rule: "exact_normalized" as const,
        variables: { id: String(i + 1) },
        expected_output: "ok",
        metadata: {}
      }));
    await evalRepo.addDatasetCases(teamA.teamId, dsLimit.id, makePgCases("base", 40));
    const [race1, race2] = await Promise.allSettled([
      evalRepo.addDatasetCases(teamA.teamId, dsLimit.id, makePgCases("race_a", 10)),
      evalRepo.addDatasetCases(teamA.teamId, dsLimit.id, makePgCases("race_b", 10))
    ]);
    expect([race1.status, race2.status].filter((st) => st === "fulfilled")).toHaveLength(1);
    expect([race1.status, race2.status].filter((st) => st === "rejected")).toHaveLength(1);
    const rejectedReason = race1.status === "rejected" ? race1.reason : (race2 as PromiseRejectedResult).reason;
    expect((rejectedReason as { code?: string }).code).toBe("dataset_case_limit_exceeded");
    const afterRace = await evalRepo.getDatasetWithCases(teamA.teamId, dsLimit.id);
    expect(afterRace?.cases).toHaveLength(50);

    await expect(
      evalRepo.addDatasetCases(teamA.teamId, dsLimit.id, makePgCases("extra", 1))
    ).rejects.toMatchObject({ code: "dataset_case_limit_exceeded" });

    // 7. M6.1: Failed evaluation run transitions to status='failed', sets completed_at, and preserves combo A result in PG16
    const pActive = await promptRepo.getActivePromptVersion(teamA.teamId, "refund_pg");
    const dsOne = await evalRepo.getDatasetWithCases(teamA.teamId, ds.id);
    const failingRun = await evalRepo.createRun({
      teamId: teamA.teamId,
      datasetId: ds.id,
      promptId: pActive!.prompt.id,
      versionAId: pActive!.version.id,
      versionA: pActive!.version.version,
      versionBId: pActive!.version.id,
      versionB: pActive!.version.version,
      modelA: "groq/openai/gpt-oss-20b",
      modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
      executionMode: "mock",
      caseLimit: 1
    });
    const flakyPgRepo = {
      ...evalRepo,
      async recordResult(input: Parameters<typeof evalRepo.recordResult>[0]) {
        if (input.combinationKey === "B") {
          throw new Error("simulated PG persistence failure");
        }
        return evalRepo.recordResult(input);
      }
    };
    await expect(
      runFourWayEvaluation({
        env,
        authHeader: `Bearer ${teamA.apiKey}`,
        baseRequestId: "pg-m61-fail",
        teamId: teamA.teamId,
        teamPolicy: teamA.policy,
        evalRepo: flakyPgRepo,
        run: failingRun,
        datasetId: ds.id,
        cases: dsOne!.cases,
        versionA: pActive!.version,
        versionB: pActive!.version,
        modelA: "groq/openai/gpt-oss-20b",
        modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
        mode: "mock",
        executeLiveEval: async () => { throw new Error("unused"); },
        mockRunner: async () => ({ outputText: "refund approved", latencyMs: 50, provider: "groq" })
      })
    ).rejects.toBeInstanceOf(EvalRunExecutionError);

    const failedCheck = await evalRepo.getRunWithResults(teamA.teamId, failingRun.id);
    expect(failedCheck?.run.status).toBe("failed");
    expect(failedCheck?.run.completed_at).not.toBeNull();
    expect(failedCheck?.run.summary.error_code).toBe("eval_run_failed");
    expect(failedCheck?.results).toHaveLength(1);
    expect(failedCheck?.results[0]?.combination_key).toBe("A");
  });

  it("enforces M7 FORCE RLS, append-only grants, composite FK, PG16 PERCENTILE_CONT metrics, spend separation, and SECURITY DEFINER admin queries", async () => {
    const teamRepo = createPostgresTeamRepository(appDatabaseUrl!);
    const obsRepo = createPostgresObservabilityRepository(appDatabaseUrl!);

    const teamA = await teamRepo.provisionTeam({
      name: "pg-m7-team-a",
      rpmLimit: 60,
      budgetInr: 500,
      tokenBudget: 100_000,
      defaultProvider: "groq",
      routingPolicy: "fastest"
    });
    const teamB = await teamRepo.provisionTeam({
      name: "pg-m7-team-b",
      rpmLimit: 60,
      budgetInr: 250,
      tokenBudget: 50_000,
      defaultProvider: "cloudflare-workers-ai",
      routingPolicy: "cheapest"
    });
    createdTeamIds.push(teamA.teamId, teamB.teamId);

    const periodStart = getUtcMonthPeriodStart();
    const baseMs = Date.now() - 10 * 60_000;
    const tIso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();

    // Persist 3 real traces + 1 synthetic trace for Team A, and 1 trace for Team B
    const traceA1Id = crypto.randomUUID();
    const traceA2Id = crypto.randomUUID();
    const traceA3Id = crypto.randomUUID();
    const traceASynId = crypto.randomUUID();
    const traceB1Id = crypto.randomUUID();

    await obsRepo.persistTrace({
      trace: {
        id: traceA1Id,
        teamId: teamA.teamId,
        requestId: "pg-m7-a1",
        apiKeyId: teamA.apiKeyId,
        method: "POST",
        route: "/v1/chat/completions",
        statusCode: 200,
        outcome: "success",
        environment: "test",
        serviceVersion: "0.7.0",
        requestedModel: "auto",
        resolvedModel: "openai/gpt-oss-20b",
        provider: "groq",
        routingMode: "team_policy",
        routingPolicy: "fastest",
        fallbackCount: 0,
        retryCount: 1,
        cacheStatus: "MISS",
        isStream: false,
        isSynthetic: false,
        latencyMs: 100,
        providerDurationMs: 85,
        timeToFirstDataMs: null,
        promptName: "refund",
        promptVersion: 1,
        evalRunId: null,
        usageAvailable: true,
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
        providerMetering: null,
        accountingOutcome: "completed",
        errorCode: null,
        startedAt: tIso(1000),
        completedAt: tIso(1100)
      },
      events: [
        {
          id: crypto.randomUUID(),
          teamId: teamA.teamId,
          traceId: traceA1Id,
          sequence: 1,
          eventType: "request_received",
          provider: null,
          model: null,
          durationMs: null,
          metadata: {}
        },
        {
          id: crypto.randomUUID(),
          teamId: teamA.teamId,
          traceId: traceA1Id,
          sequence: 2,
          eventType: "provider_completed",
          provider: "groq",
          model: "openai/gpt-oss-20b",
          durationMs: 85,
          metadata: { attempt: 2 }
        }
      ]
    });

    await obsRepo.persistTrace({
      trace: {
        id: traceA2Id,
        teamId: teamA.teamId,
        requestId: "pg-m7-a2",
        apiKeyId: teamA.apiKeyId,
        method: "POST",
        route: "/v1/chat/completions",
        statusCode: 200,
        outcome: "success",
        environment: "test",
        serviceVersion: "0.7.0",
        requestedModel: "auto",
        resolvedModel: "openai/gpt-oss-20b",
        provider: "groq",
        routingMode: "team_policy",
        routingPolicy: "fastest",
        fallbackCount: 0,
        retryCount: 0,
        cacheStatus: "HIT",
        isStream: false,
        isSynthetic: false,
        latencyMs: 200,
        providerDurationMs: null,
        timeToFirstDataMs: null,
        promptName: null,
        promptVersion: null,
        evalRunId: null,
        usageAvailable: false,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        providerMetering: null,
        accountingOutcome: "cache_hit",
        errorCode: null,
        startedAt: tIso(2000),
        completedAt: tIso(2200)
      },
      events: []
    });

    await obsRepo.persistTrace({
      trace: {
        id: traceA3Id,
        teamId: teamA.teamId,
        requestId: "pg-m7-a3",
        apiKeyId: teamA.apiKeyId,
        method: "POST",
        route: "/v1/chat/completions",
        statusCode: 502,
        outcome: "error",
        environment: "test",
        serviceVersion: "0.7.0",
        requestedModel: "auto",
        resolvedModel: "@cf/zai-org/glm-4.7-flash",
        provider: "cloudflare-workers-ai",
        routingMode: "team_policy",
        routingPolicy: "fastest",
        fallbackCount: 1,
        retryCount: 0,
        cacheStatus: "BYPASS",
        isStream: false,
        isSynthetic: false,
        latencyMs: 300,
        providerDurationMs: null,
        timeToFirstDataMs: null,
        promptName: null,
        promptVersion: null,
        evalRunId: null,
        usageAvailable: false,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        providerMetering: null,
        accountingOutcome: "failed",
        errorCode: "upstream_error",
        startedAt: tIso(3000),
        completedAt: tIso(3300)
      },
      events: []
    });

    await obsRepo.persistTrace({
      trace: {
        id: traceASynId,
        teamId: teamA.teamId,
        requestId: "pg-m7-asyn",
        apiKeyId: teamA.apiKeyId,
        method: "POST",
        route: "/v1/chat/completions",
        statusCode: 200,
        outcome: "success",
        environment: "test",
        serviceVersion: "0.7.0",
        requestedModel: "auto",
        resolvedModel: "openai/gpt-oss-20b",
        provider: "groq",
        routingMode: "team_policy",
        routingPolicy: "fastest",
        fallbackCount: 0,
        retryCount: 0,
        cacheStatus: "BYPASS",
        isStream: false,
        isSynthetic: true,
        latencyMs: 9999,
        providerDurationMs: 9999,
        timeToFirstDataMs: null,
        promptName: null,
        promptVersion: null,
        evalRunId: null,
        usageAvailable: false,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        providerMetering: null,
        accountingOutcome: null,
        errorCode: null,
        startedAt: tIso(4000),
        completedAt: tIso(13999)
      },
      events: []
    });

    await obsRepo.persistTrace({
      trace: {
        id: traceB1Id,
        teamId: teamB.teamId,
        requestId: "pg-m7-b1",
        apiKeyId: teamB.apiKeyId,
        method: "POST",
        route: "/v1/chat/completions",
        statusCode: 200,
        outcome: "success",
        environment: "test",
        serviceVersion: "0.7.0",
        requestedModel: "auto",
        resolvedModel: "@cf/zai-org/glm-4.7-flash",
        provider: "cloudflare-workers-ai",
        routingMode: "team_policy",
        routingPolicy: "cheapest",
        fallbackCount: 0,
        retryCount: 0,
        cacheStatus: "MISS",
        isStream: false,
        isSynthetic: false,
        latencyMs: 400,
        providerDurationMs: 350,
        timeToFirstDataMs: null,
        promptName: null,
        promptVersion: null,
        evalRunId: null,
        usageAvailable: true,
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        providerMetering: { neurons: 1.5 },
        accountingOutcome: "completed",
        errorCode: null,
        startedAt: tIso(5000),
        completedAt: tIso(5400)
      },
      events: []
    });

    // Seed authoritative usage ledger entries for Team A (one priced, one reservation_estimate)
    const r1 = await teamRepo.reserveTeamBudget({
      teamId: teamA.teamId,
      apiKeyId: teamA.apiKeyId,
      requestId: "pg-m7-a1",
      stream: false,
      reserveTokens: 100,
      reserveCostInr: "0.500000",
      enforceInr: true,
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-27",
      exchangeRateUsdToInr: "84.0000"
    });
    if (!r1.allowed) throw new Error("expected r1 allowed");
    await teamRepo.settleUsage({
      teamId: teamA.teamId,
      ledgerId: r1.ledgerId,
      outcome: "completed",
      provider: "groq",
      model: "openai/gpt-oss-20b",
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      estimatedCostInr: "0.250000",
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-27",
      exchangeRateUsdToInr: "84.0000"
    });
    const r2 = await teamRepo.reserveTeamBudget({
      teamId: teamA.teamId,
      apiKeyId: teamA.apiKeyId,
      requestId: "pg-m7-a-est",
      stream: false,
      reserveTokens: 50,
      reserveCostInr: "0.150000",
      enforceInr: true,
      pricingSource: "pg-test-fixture",
      pricingEffectiveDate: "2026-12-27",
      exchangeRateUsdToInr: "84.0000"
    });
    if (!r2.allowed) throw new Error("expected r2 allowed");
    await teamRepo.settleUsage({
      teamId: teamA.teamId,
      ledgerId: r2.ledgerId,
      outcome: "completed_usage_unavailable",
      provider: "cloudflare-workers-ai",
      model: "@cf/zai-org/glm-4.7-flash",
      unavailableEstimateTokens: 50,
      unavailableEstimateCostInr: "0.150000"
    });

    // Append-only enforcement, composite FK cross-team denial, pooled connection reset & index plan check
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    try {
      const client = await pool.connect();
      try {
        // Each failing statement runs inside its own transaction so PG never masks subsequent errors with 25P02.
        await expect(
          withTenantTransaction(client, teamA.teamId, (tx) =>
            tx.query(`UPDATE request_traces SET outcome = 'error' WHERE id = $1::uuid`, [traceA1Id])
          )
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          withTenantTransaction(client, teamA.teamId, (tx) =>
            tx.query(`DELETE FROM request_traces WHERE id = $1::uuid`, [traceA1Id])
          )
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          withTenantTransaction(client, teamA.teamId, (tx) =>
            tx.query(`UPDATE trace_events SET event_type = 'x' WHERE trace_id = $1::uuid`, [traceA1Id])
          )
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          withTenantTransaction(client, teamA.teamId, (tx) =>
            tx.query(`DELETE FROM trace_events WHERE trace_id = $1::uuid`, [traceA1Id])
          )
        ).rejects.toMatchObject({ code: "42501" });
        // Composite FK prevents inserting Team A event referencing Team B trace_id (even inside valid Team A tenant txn)
        await expect(
          withTenantTransaction(client, teamA.teamId, (tx) =>
            tx.query(
              `INSERT INTO trace_events (id, team_id, trace_id, sequence, event_type, metadata)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'request_received', '{}'::jsonb)`,
              [crypto.randomUUID(), teamA.teamId, traceB1Id]
            )
          )
        ).rejects.toMatchObject({ code: "23503" });

        await withTenantTransaction(client, teamA.teamId, async (tx) => {
          await tx.query("SET LOCAL enable_seqscan = off");
          const plan = await tx.query<{ "QUERY PLAN": string }>(
            `EXPLAIN SELECT id FROM request_traces WHERE team_id = $1::uuid ORDER BY started_at DESC, id DESC LIMIT 25`,
            [teamA.teamId]
          );
          const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
          expect(planText).toMatch(/Index (Only )?Scan using idx_request_traces_(team_)?started/);
        });

        // Pooled connection reuse must not retain Team A context
        const postPool = await client.query(`SELECT id FROM request_traces WHERE team_id = $1::uuid`, [teamA.teamId]);
        expect(postPool.rowCount).toBe(0);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }

    const filter = {
      startIso: new Date(baseMs - 60_000).toISOString(),
      endIso: new Date(Date.now() + 60_000).toISOString()
    };

    // Team A overview excludes synthetic 9999ms row and computes PG16 PERCENTILE_CONT
    const ovA = await obsRepo.getTeamOverview(teamA.teamId, filter);
    expect(ovA.total_requests).toBe(3);
    expect(ovA.p50_latency_ms).toBe(200);
    expect(ovA.cache_hits).toBe(1);
    expect(ovA.cache_misses).toBe(1);
    expect(ovA.cache_bypasses).toBe(1);
    expect(ovA.cache_hit_rate_pct).toBe(50);
    expect(ovA.estimated_spend_inr).toBe("0.250000");

    // Cross-tenant detail read returns null
    expect(await obsRepo.getTeamTraceDetail(teamA.teamId, traceB1Id)).toBeNull();
    const detailA1 = await obsRepo.getTeamTraceDetail(teamA.teamId, traceA1Id);
    expect(detailA1?.events.map((e) => e.sequence)).toEqual([1, 2]);

    // Keyset pagination
    const page1 = await obsRepo.listTeamTraces(teamA.teamId, { ...filter, limit: 2 });
    expect(page1.traces).toHaveLength(2);
    expect(page1.next_cursor).not.toBeNull();
    const decoded = Buffer.from(
      page1.next_cursor!.replace(/-/g, "+").replace(/_/g, "/"),
      "base64"
    ).toString("utf8");
    const sep = decoded.lastIndexOf("|");
    const page2 = await obsRepo.listTeamTraces(teamA.teamId, {
      ...filter,
      limit: 2,
      cursorStartedAt: decoded.slice(0, sep),
      cursorId: decoded.slice(sep + 1)
    });
    expect(page2.traces).toHaveLength(1);
    expect(page2.next_cursor).toBeNull();

    // Spend visibility separates provider-reported vs reservation estimate vs unpriced Team B (null)
    const budgetA = await obsRepo.getTeamBudgetStatus(teamA.teamId, periodStart);
    expect(budgetA?.tokens_used_provider_reported).toBe(30);
    expect(budgetA?.tokens_used_estimated).toBe(50);
    expect(budgetA?.spend_inr_estimated_from_reported).toBe("0.250000");
    expect(budgetA?.spend_inr_reservation_estimate).toBe("0.150000");
    const budgetB = await obsRepo.getTeamBudgetStatus(teamB.teamId, periodStart);
    expect(budgetB?.spend_inr_estimated_from_reported).toBeNull();
    expect(budgetB?.pricing_available).toBe(false);

    // Timeseries, providers, models
    const tsA = await obsRepo.getTeamTimeseries(teamA.teamId, filter);
    expect(tsA.bucket_unit).toBe("hour");
    expect(tsA.points.reduce((s, p) => s + p.total_requests, 0)).toBe(3);
    expect((await obsRepo.getTeamProviders(teamA.teamId, filter)).length).toBeGreaterThanOrEqual(2);
    expect((await obsRepo.getTeamModels(teamA.teamId, filter)).length).toBeGreaterThanOrEqual(2);

    // Admin SECURITY DEFINER cross-team queries via restricted tomato_app
    const adminOv = await obsRepo.getAdminOverview(filter);
    expect(adminOv.total_requests).toBeGreaterThanOrEqual(4);
    const adminTeams = await obsRepo.getAdminTeams(periodStart, filter);
    expect(adminTeams.some((t) => t.team_id === teamA.teamId)).toBe(true);
    expect(adminTeams.some((t) => t.team_id === teamB.teamId)).toBe(true);
    expect((await obsRepo.getAdminProviders(filter)).length).toBeGreaterThanOrEqual(2);
    expect((await obsRepo.getAdminModels(filter)).length).toBeGreaterThanOrEqual(2);
    const adminTraces = await obsRepo.listAdminTraces({ ...filter, teamId: teamB.teamId });
    expect(adminTraces.traces.some((t) => t.id === traceB1Id)).toBe(true);
    expect(adminTraces.traces.every((t) => t.team_id === teamB.teamId)).toBe(true);
  });

  it("M7.1: revokes PUBLIC EXECUTE on all 5 SECURITY DEFINER admin functions and reports honest complete/partial/unavailable pricing on PG16", async () => {
    expect(adminDatabaseUrl).toBeTruthy();
    const teamRepo = createPostgresTeamRepository(appDatabaseUrl!);
    const obsRepo = createPostgresObservabilityRepository(appDatabaseUrl!);
    const unprivRole = `m71_unpriv_${crypto.randomUUID().slice(0, 8).replace(/-/g, "")}`;
    const unprivPwd = `Unpriv_${crypto.randomUUID()}_!9`;
    const adminClient = new pg.Client({ connectionString: adminDatabaseUrl });
    await adminClient.connect();

    const adminFns = [
      { name: "app_admin_observability_overview", call: "SELECT * FROM app_admin_observability_overview(NOW()-interval '1 day', NOW(), NULL, NULL)" },
      { name: "app_admin_observability_teams", call: "SELECT * FROM app_admin_observability_teams(NOW()-interval '1 day', NOW(), CURRENT_DATE)" },
      { name: "app_admin_observability_providers", call: "SELECT * FROM app_admin_observability_providers(NOW()-interval '1 day', NOW())" },
      { name: "app_admin_observability_models", call: "SELECT * FROM app_admin_observability_models(NOW()-interval '1 day', NOW())" },
      { name: "app_admin_list_traces", call: "SELECT * FROM app_admin_list_traces(NOW()-interval '1 day', NOW())" }
    ];

    try {
      // 1. Inspect ACL metadata and has_function_privilege for PUBLIC and tomato_app
      const aclRes = await adminClient.query<{
        proname: string;
        prosecdef: boolean;
        proacl: string[] | null;
        public_exec: boolean;
        tomato_app_exec: boolean;
      }>(
        `SELECT p.proname,
                p.prosecdef,
                p.proacl::text[],
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('tomato_app', p.oid, 'EXECUTE') AS tomato_app_exec
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND p.proname = ANY($1::text[])
          ORDER BY p.proname`,
        [adminFns.map((f) => f.name)]
      );
      expect(aclRes.rows).toHaveLength(5);
      for (const row of aclRes.rows) {
        expect(row.prosecdef).toBe(true);
        expect(row.public_exec).toBe(false);
        expect(row.tomato_app_exec).toBe(true);
        expect((row.proacl ?? []).some((entry) => entry.startsWith("=X/"))).toBe(false);
      }

      // 2. Unrelated unprivileged role cannot execute ANY of the 5 functions
      const ident = adminClient.escapeIdentifier(unprivRole);
      const lit = adminClient.escapeLiteral(unprivPwd);
      await adminClient.query(
        `CREATE ROLE ${ident} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${lit}`
      );
      const unprivUrl = new URL(appDatabaseUrl!);
      unprivUrl.username = unprivRole;
      unprivUrl.password = unprivPwd;
      const unprivClient = new pg.Client({ connectionString: unprivUrl.toString() });
      await unprivClient.connect();
      try {
        for (const fn of adminFns) {
          const privCheck = await unprivClient.query<{ can_exec: boolean }>(
            `SELECT has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_exec
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = $1`,
            [fn.name]
          );
          expect(privCheck.rows[0]?.can_exec).toBe(false);
          await expect(unprivClient.query(fn.call)).rejects.toMatchObject({ code: "42501" });
        }
      } finally {
        await unprivClient.end();
        await adminClient.query(`DROP ROLE IF EXISTS ${ident}`);
      }

      // 3. Gateway admin route still works with valid TOMATO_ADMIN_API_KEY and rejects invalid/missing
      const adminSecret = "adm_pg_integration_secret_0123456789";
      const app = createApp({
        teamRepository: teamRepo,
        observabilityRepository: obsRepo
      });
      const gwEnv = {
        ENVIRONMENT: "test",
        SERVICE_VERSION: "0.7.1",
        DATABASE_URL: appDatabaseUrl!,
        TOMATO_ADMIN_API_KEY: adminSecret
      };
      expect((await app.request("/api/admin/observability/overview", {}, gwEnv)).status).toBe(401);
      expect(
        (await app.request("/api/admin/observability/overview", { headers: { authorization: "Bearer bad" } }, gwEnv)).status
      ).toBe(401);
      expect(
        (await app.request("/api/admin/observability/overview", { headers: { authorization: `Bearer ${adminSecret}` } }, gwEnv)).status
      ).toBe(200);

      // 4. Real PG16 pricing completeness scenarios (A: complete, B/D/E: mixed/partial, C: unavailable, F: reservations)
      const tComp = await teamRepo.provisionTeam({ name: "pg-m71-complete", rpmLimit: 60, budgetInr: 100, tokenBudget: 50_000 });
      const tMix = await teamRepo.provisionTeam({ name: "pg-m71-mixed", rpmLimit: 60, budgetInr: 100, tokenBudget: 50_000 });
      const tNone = await teamRepo.provisionTeam({ name: "pg-m71-none", rpmLimit: 60, budgetInr: 100, tokenBudget: 50_000 });
      createdTeamIds.push(tComp.teamId, tMix.teamId, tNone.teamId);
      const periodStart = getUtcMonthPeriodStart();
      const beforeCompIso = (
        await adminClient.query<{ ts: Date }>("SELECT clock_timestamp() AS ts")
      ).rows[0]!.ts.toISOString();
      const t0 = Date.parse(beforeCompIso);
      const startIso = beforeCompIso;

      const insertTrace = (teamId: string, apiKeyId: string, provider: "groq" | "cloudflare-workers-ai", model: string, startedIso: string) =>
        obsRepo.persistTrace({
          trace: {
            id: crypto.randomUUID(),
            teamId,
            requestId: `m71-${crypto.randomUUID().slice(0, 8)}`,
            apiKeyId,
            method: "POST",
            route: "/v1/chat/completions",
            statusCode: 200,
            outcome: "success",
            environment: "test",
            serviceVersion: "0.7.1",
            requestedModel: "auto",
            resolvedModel: model,
            provider,
            routingMode: "team_policy",
            routingPolicy: "cheapest",
            fallbackCount: 0,
            retryCount: 0,
            cacheStatus: "MISS",
            isStream: false,
            isSynthetic: false,
            latencyMs: 50,
            providerDurationMs: 40,
            timeToFirstDataMs: null,
            promptName: null,
            promptVersion: null,
            evalRunId: null,
            usageAvailable: true,
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            providerMetering: null,
            accountingOutcome: "completed",
            errorCode: null,
            startedAt: startedIso,
            completedAt: startedIso
          },
          events: []
        });

      const addLedger = async (
        teamId: string,
        apiKeyId: string,
        provider: "groq" | "cloudflare-workers-ai",
        model: string,
        mode: "priced" | "unpriced" | "reservation_estimate"
      ) => {
        const res = await teamRepo.reserveTeamBudget({
          teamId,
          apiKeyId,
          requestId: `m71-l-${crypto.randomUUID().slice(0, 8)}`,
          stream: false,
          reserveTokens: 50,
          reserveCostInr: mode === "unpriced" ? "0.000000" : "0.500000",
          enforceInr: mode === "priced",
          pricingSource: mode === "unpriced" ? undefined : "pg-m71-fixture",
          pricingEffectiveDate: mode === "unpriced" ? undefined : "2026-12-27",
          exchangeRateUsdToInr: mode === "unpriced" ? undefined : "84.0000"
        });
        if (!res.allowed) throw new Error("expected reservation allowed");
        if (mode === "reservation_estimate") {
          await teamRepo.settleUsage({
            teamId,
            ledgerId: res.ledgerId,
            outcome: "completed_usage_unavailable",
            provider,
            model,
            unavailableEstimateTokens: 50,
            unavailableEstimateCostInr: "0.200000"
          });
        } else {
          await teamRepo.settleUsage({
            teamId,
            ledgerId: res.ledgerId,
            outcome: "completed",
            provider,
            model,
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            estimatedCostInr: mode === "priced" ? "0.250000" : undefined,
            pricingSource: mode === "priced" ? "pg-m71-fixture" : undefined,
            pricingEffectiveDate: mode === "priced" ? "2026-12-27" : undefined,
            exchangeRateUsdToInr: mode === "priced" ? "84.0000" : undefined
          });
        }
      };

      // Team Complete: 2 priced groq + 1 separate reservation_estimate
      await new Promise((r) => setTimeout(r, 15));
      const tCompTraceIso = (await adminClient.query<{ ts: Date }>("SELECT clock_timestamp() AS ts")).rows[0]!.ts.toISOString();
      await insertTrace(tComp.teamId, tComp.apiKeyId, "groq", "openai/gpt-oss-20b", tCompTraceIso);
      await addLedger(tComp.teamId, tComp.apiKeyId, "groq", "openai/gpt-oss-20b", "priced");
      await addLedger(tComp.teamId, tComp.apiKeyId, "groq", "openai/gpt-oss-20b", "priced");
      await addLedger(tComp.teamId, tComp.apiKeyId, "groq", "openai/gpt-oss-20b", "reservation_estimate");
      const afterCompIso = (
        await adminClient.query<{ ts: Date }>("SELECT clock_timestamp() AS ts")
      ).rows[0]!.ts.toISOString();
      await new Promise((r) => setTimeout(r, 15));

      // Team Mixed: groq priced (complete), cloudflare priced + unpriced (partial)
      const tMixTrace1Iso = (await adminClient.query<{ ts: Date }>("SELECT clock_timestamp() AS ts")).rows[0]!.ts.toISOString();
      await insertTrace(tMix.teamId, tMix.apiKeyId, "groq", "openai/gpt-oss-20b", tMixTrace1Iso);
      await insertTrace(tMix.teamId, tMix.apiKeyId, "cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", tMixTrace1Iso);
      await addLedger(tMix.teamId, tMix.apiKeyId, "groq", "openai/gpt-oss-20b", "priced");
      await addLedger(tMix.teamId, tMix.apiKeyId, "cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", "priced");
      await addLedger(tMix.teamId, tMix.apiKeyId, "cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", "unpriced");

      // Team Unavailable: only unpriced provider_reported entry
      const tNoneTraceIso = (await adminClient.query<{ ts: Date }>("SELECT clock_timestamp() AS ts")).rows[0]!.ts.toISOString();
      await insertTrace(tNone.teamId, tNone.apiKeyId, "groq", "openai/gpt-oss-20b", tNoneTraceIso);
      await addLedger(tNone.teamId, tNone.apiKeyId, "groq", "openai/gpt-oss-20b", "unpriced");

      const endIso = new Date(Math.max(Date.now(), t0) + 60_000).toISOString();
      const filter = { startIso, endIso };
      const completeWindow = { startIso: beforeCompIso, endIso: afterCompIso };
      const ovComp = await obsRepo.getTeamOverview(tComp.teamId, filter);
      expect(ovComp.pricing_coverage).toBe("complete");
      expect(ovComp.estimated_spend_inr).toBe("0.500000");
      expect(ovComp.priced_reported_count).toBe(2);
      expect(ovComp.unpriced_reported_count).toBe(0);

      const budComp = await obsRepo.getTeamBudgetStatus(tComp.teamId, periodStart);
      expect(budComp?.pricing_coverage).toBe("complete");
      expect(budComp?.spend_inr_estimated_from_reported).toBe("0.500000");
      expect(budComp?.spend_inr_reservation_estimate).toBe("0.200000");
      expect(budComp?.spend_utilization_pct).toBe(0.7); // (0.50 + 0.20) / 100 * 100
      expect(budComp?.by_model.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
        pricing_coverage: "complete",
        estimated_cost_inr: "0.500000",
        unpriced_reported_count: 0,
        reservation_estimate_inr: "0.200000",
        provider_reported_tokens: 30,
        estimated_tokens: 50
      });

      const ovMix = await obsRepo.getTeamOverview(tMix.teamId, filter);
      expect(ovMix.pricing_coverage).toBe("partial");
      expect(ovMix.estimated_spend_inr).toBeNull();
      expect(ovMix.priced_reported_count).toBe(2);
      expect(ovMix.unpriced_reported_count).toBe(1);

      const provMix = await obsRepo.getTeamProviders(tMix.teamId, filter);
      expect(provMix.find((p) => p.provider === "groq")?.pricing_coverage).toBe("complete");
      expect(provMix.find((p) => p.provider === "groq")?.estimated_cost_inr).toBe("0.250000");
      expect(provMix.find((p) => p.provider === "cloudflare-workers-ai")?.pricing_coverage).toBe("partial");
      expect(provMix.find((p) => p.provider === "cloudflare-workers-ai")?.estimated_cost_inr).toBeNull();

      // Team model-level pricing coverage via getTeamModels() on PG16
      const modelsMix = await obsRepo.getTeamModels(tMix.teamId, filter);
      expect(modelsMix.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
        pricing_coverage: "complete",
        estimated_cost_inr: "0.250000",
        cost_is_estimate: true,
        priced_reported_count: 1,
        unpriced_reported_count: 0
      });
      expect(modelsMix.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        cost_is_estimate: false,
        priced_reported_count: 1,
        unpriced_reported_count: 1
      });

      const budMix = await obsRepo.getTeamBudgetStatus(tMix.teamId, periodStart);
      expect(budMix?.pricing_coverage).toBe("partial");
      expect(budMix?.spend_inr_estimated_from_reported).toBeNull();
      expect(budMix?.spend_utilization_pct).toBeNull();
      expect(budMix?.by_provider.find((p) => p.provider === "groq")?.pricing_coverage).toBe("complete");
      expect(budMix?.by_provider.find((p) => p.provider === "cloudflare-workers-ai")?.pricing_coverage).toBe("partial");
      expect(budMix?.by_model.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
        pricing_coverage: "complete",
        estimated_cost_inr: "0.250000",
        unpriced_reported_count: 0,
        reservation_estimate_inr: "0.000000"
      });
      expect(budMix?.by_model.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        unpriced_reported_count: 1,
        reservation_estimate_inr: "0.000000"
      });
      expect(budMix?.daily_spend[0]?.pricing_coverage).toBe("partial");
      expect(budMix?.daily_spend[0]?.estimated_cost_inr).toBeNull();

      const budNone = await obsRepo.getTeamBudgetStatus(tNone.teamId, periodStart);
      expect(budNone?.pricing_coverage).toBe("unavailable");
      expect(budNone?.spend_inr_estimated_from_reported).toBeNull();
      expect(budNone?.spend_utilization_pct).toBeNull();

      // Admin SQL functions via restricted tomato_app: complete sub-window vs mixed full window
      const admProvsComp = await obsRepo.getAdminProviders(completeWindow);
      expect(admProvsComp.find((p) => p.provider === "groq")).toMatchObject({
        pricing_coverage: "complete",
        estimated_cost_inr: "0.500000",
        cost_is_estimate: true,
        priced_reported_count: 2,
        unpriced_reported_count: 0
      });
      const admModelsComp = await obsRepo.getAdminModels(completeWindow);
      expect(admModelsComp.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
        pricing_coverage: "complete",
        estimated_cost_inr: "0.500000",
        cost_is_estimate: true,
        priced_reported_count: 2,
        unpriced_reported_count: 0
      });

      const admProvsFull = await obsRepo.getAdminProviders(filter);
      expect(admProvsFull.find((p) => p.provider === "groq")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        cost_is_estimate: false,
        priced_reported_count: 3,
        unpriced_reported_count: 1
      });
      expect(admProvsFull.find((p) => p.provider === "cloudflare-workers-ai")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        cost_is_estimate: false,
        priced_reported_count: 1,
        unpriced_reported_count: 1
      });
      const admModelsFull = await obsRepo.getAdminModels(filter);
      expect(admModelsFull.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        cost_is_estimate: false,
        priced_reported_count: 3,
        unpriced_reported_count: 1
      });
      expect(admModelsFull.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")).toMatchObject({
        pricing_coverage: "partial",
        estimated_cost_inr: null,
        cost_is_estimate: false,
        priced_reported_count: 1,
        unpriced_reported_count: 1
      });

      const admOv = await obsRepo.getAdminOverview(filter);
      expect(admOv.pricing_coverage).toBe("partial");
      expect(admOv.estimated_spend_inr).toBeNull();
      const admTeams = await obsRepo.getAdminTeams(periodStart, filter);
      expect(admTeams.find((t) => t.team_id === tComp.teamId)?.pricing_coverage).toBe("complete");
      expect(admTeams.find((t) => t.team_id === tComp.teamId)?.spend_inr_estimated_from_reported).toBe("0.500000");
      expect(admTeams.find((t) => t.team_id === tMix.teamId)?.pricing_coverage).toBe("partial");
      expect(admTeams.find((t) => t.team_id === tMix.teamId)?.spend_inr_estimated_from_reported).toBeNull();
      expect(admTeams.find((t) => t.team_id === tNone.teamId)?.pricing_coverage).toBe("unavailable");
      expect(admTeams.find((t) => t.team_id === tNone.teamId)?.spend_inr_estimated_from_reported).toBeNull();
    } finally {
      await adminClient.query(`DROP ROLE IF EXISTS ${adminClient.escapeIdentifier(unprivRole)}`).catch(() => {});
      await adminClient.end();
    }
  });
});
