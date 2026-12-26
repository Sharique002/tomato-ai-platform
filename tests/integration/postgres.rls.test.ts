import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalTeamResponseSchema
} from "@tomato-ai/contracts";
import {
  createPostgresTeamRepository,
  hashApiKey,
  withTenantTransaction
} from "@tomato-ai/db";
import { createApp } from "../../apps/gateway/src/app";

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
        "usage_ledger"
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
});
