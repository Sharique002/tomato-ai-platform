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

describe.skipIf(!enabled)("PostgreSQL 16 RLS & multi-tenant integration tests", () => {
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

  it("verifies restricted non-owner role has NOSUPERUSER and NOBYPASSRLS and blocks privileged tables", async () => {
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

      // Cannot read migrations table
      await expect(pool.query("SELECT * FROM schema_migrations")).rejects.toMatchObject({
        code: "42501"
      });

      // Cannot insert directly into teams bypassing provisioning function
      await expect(
        pool.query("INSERT INTO teams (name) VALUES ('bypass-attempt')")
      ).rejects.toMatchObject({ code: "42501" });

      // Without tenant context set, RLS returns 0 rows
      expect((await pool.query("SELECT id FROM teams")).rowCount).toBe(0);
      expect((await pool.query("SELECT id FROM api_keys")).rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("provisions teams via POST /api/eval/team, hashes keys, enforces RLS across pooled reuse, and routes model=auto", async () => {
    const repo = createPostgresTeamRepository(appDatabaseUrl!);
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedBodies.push({ url: String(input), body });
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
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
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

    // Provision Team A via exact evaluator hook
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

    // Provision Team B directly with cloudflare-workers-ai default provider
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
    if (authA.status !== "authenticated") {
      throw new Error("Expected Team A auth");
    }
    createdTeamIds.push(authA.teamId);
    expect(authA.policy.rpmLimit).toBe(120);
    expect(authA.policy.budgetInr).toBe("750.2500");
    expect(authA.policy.blockedTopics).toEqual(["politics", "medical"]);

    // Verify raw API key is NOT stored in api_keys (only SHA-256 hash)
    if (adminDatabaseUrl) {
      const admin = new pg.Client({ connectionString: adminDatabaseUrl });
      await admin.connect();
      try {
        const stored = await admin.query<{ key_hash: string; key_prefix: string }>(
          "SELECT key_hash, key_prefix FROM api_keys WHERE team_id = $1",
          [authA.teamId]
        );
        expect(stored.rows[0]?.key_hash).toBe(hashA);
        expect(stored.rows[0]?.key_hash).not.toContain(jsonA.api_key);
        expect(stored.rows[0]?.key_prefix).not.toBe(jsonA.api_key);
      } finally {
        await admin.end();
      }
    }

    // Verify RLS isolation & zero context leakage across transactions on a SINGLE pooled connection
    const pool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });
    const client = await pool.connect();
    try {
      await withTenantTransaction(client, authA.teamId, async (tx) => {
        const teams = await tx.query<{ id: string }>("SELECT id FROM teams");
        expect(teams.rows.map((r) => r.id)).toEqual([authA.teamId]);

        const keys = await tx.query<{ team_id: string }>("SELECT team_id FROM api_keys");
        expect(keys.rows.map((r) => r.team_id)).toEqual([authA.teamId]);

        const updateOtherTeam = await tx.query(
          "UPDATE teams SET name = 'hijacked' WHERE id = $1",
          [teamB.teamId]
        );
        expect(updateOtherTeam.rowCount).toBe(0);

        const revokeOtherKey = await tx.query(
          "UPDATE api_keys SET active = FALSE, revoked_at = NOW() WHERE team_id = $1",
          [teamB.teamId]
        );
        expect(revokeOtherKey.rowCount).toBe(0);
      });

      // After COMMIT, same pooled connection MUST have empty tenant context and return 0 rows!
      const settingRes = await client.query<{ val: string | null }>(
        "SELECT current_setting('app.current_team_id', true) AS val"
      );
      expect(settingRes.rows[0]?.val || "").toBe("");
      expect((await client.query("SELECT id FROM teams")).rowCount).toBe(0);

      // Reusing exact same connection for Team B exposes ONLY Team B
      await withTenantTransaction(client, teamB.teamId, async (tx) => {
        const teams = await tx.query<{ id: string }>("SELECT id FROM teams");
        expect(teams.rows.map((r) => r.id)).toEqual([teamB.teamId]);
      });
    } finally {
      client.release();
      await pool.end();
    }

    // Repository cross-tenant revocation attempt must return false
    expect(await repo.revokeApiKey(authA.teamId, teamB.apiKeyId)).toBe(false);

    // Authenticated gateway request with model="auto" routes Team A -> groq, Team B -> cloudflare-workers-ai
    const gwResA = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jsonA.api_key}`
        },
        body: JSON.stringify({
          model: "auto",
          team_id: teamB.teamId, // Must be ignored
          messages: [{ role: "user", content: "hi" }]
        })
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
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamB.apiKey}`
        },
        body: JSON.stringify({
          model: "unrecognized-alias",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      env
    );
    expect(gwResB.status).toBe(200);
    expect(gwResB.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(gwResB.headers.get("x-tomato-routing-mode")).toBe("team_policy");

    // Revoke Team A's own key -> gateway immediately rejects with 401 revoked_api_key
    expect(await repo.revokeApiKey(authA.teamId, authA.apiKeyId)).toBe(true);
    const afterRevoke = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jsonA.api_key}`
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      env
    );
    expect(afterRevoke.status).toBe(401);
    expect(((await afterRevoke.json()) as { error: { code: string } }).error.code).toBe(
      "revoked_api_key"
    );
  });
});
