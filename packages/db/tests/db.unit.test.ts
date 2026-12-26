import { describe, expect, it, vi } from "vitest";
import {
  createTeamRepository,
  extractApiKeyPrefix,
  extractBearerToken,
  generateApiKey,
  hashApiKey,
  isValidApiKeyFormat,
  timingSafeEqualHex,
  withTenantTransaction,
  type SqlQueryable
} from "../src/index";

describe("@tomato-ai/db crypto helpers", () => {
  it("generates unique high-entropy tmt_ API keys and deterministic SHA-256 hashes", async () => {
    const key1 = generateApiKey();
    const key2 = generateApiKey();

    expect(key1).not.toBe(key2);
    expect(isValidApiKeyFormat(key1)).toBe(true);
    expect(extractApiKeyPrefix(key1)).toBe(key1.slice(0, 12));
    expect(isValidApiKeyFormat("sk-not-tomato")).toBe(false);
    expect(isValidApiKeyFormat("tmt_short")).toBe(false);

    const hash1a = await hashApiKey(key1);
    const hash1b = await hashApiKey(key1);
    const hash2 = await hashApiKey(key2);

    expect(hash1a).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1a).toBe(hash1b);
    expect(hash1a).not.toBe(hash2);
    expect(timingSafeEqualHex(hash1a, hash1b)).toBe(true);
    expect(timingSafeEqualHex(hash1a, hash2)).toBe(false);
    expect(timingSafeEqualHex(hash1a, "abcd")).toBe(false);
  });

  it("extracts Bearer tokens and rejects missing or malformed Authorization headers", () => {
    expect(extractBearerToken(undefined)).toEqual({ status: "missing" });
    expect(extractBearerToken("   ")).toEqual({ status: "missing" });
    expect(extractBearerToken("Basic abc123")).toEqual({ status: "malformed" });
    expect(extractBearerToken("Bearer")).toEqual({ status: "malformed" });
    expect(extractBearerToken("Bearer tok1 tok2")).toEqual({ status: "malformed" });
    expect(extractBearerToken("Bearer tmt_valid_token_value")).toEqual({
      status: "ok",
      token: "tmt_valid_token_value"
    });
  });
});

describe("@tomato-ai/db transactions & repository", () => {
  it("scopes tenant queries with transaction-local set_config and rolls back on error", async () => {
    const queries: Array<{ text: string; params?: readonly unknown[] }> = [];
    const client: SqlQueryable = {
      async query(text, params) {
        queries.push({ text, params });
        return { rows: [], rowCount: 0 };
      }
    };

    const teamId = "11111111-1111-4111-8111-111111111111";
    await withTenantTransaction(client, teamId, async (tx) => {
      await tx.query("SELECT * FROM teams WHERE id = $1", [teamId]);
    });

    expect(queries.map((q) => q.text)).toEqual([
      "BEGIN",
      "SELECT set_config('app.current_team_id', $1, true)",
      "SELECT * FROM teams WHERE id = $1",
      "COMMIT"
    ]);
    expect(queries[1]?.params).toEqual([teamId]);

    queries.length = 0;
    await expect(
      withTenantTransaction(client, teamId, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(queries.at(-1)?.text).toBe("ROLLBACK");

    await expect(
      withTenantTransaction(client, "not-a-uuid", async () => "x")
    ).rejects.toThrow(/Invalid teamId UUID/);
  });

  it("never passes raw API keys to SQL during provisioning and detects revoked keys", async () => {
    let capturedProvisionParams: readonly unknown[] = [];
    let storedHash = "";
    let revokedAt: string | null = null;
    let active = true;

    const queryMock = vi.fn(async (text: string, params?: readonly unknown[]) => {
      if (text.includes("app_provision_team_with_key")) {
        capturedProvisionParams = params ?? [];
        storedHash = String(params?.[6] ?? "");
        return {
          rows: [
            {
              team_id: "22222222-2222-4222-8222-222222222222",
              api_key_id: "33333333-3333-4333-8333-333333333333",
              team_name: String(params?.[0]),
              rpm_limit: Number(params?.[1]),
              key_rpm_limit: Number(params?.[9] ?? params?.[1]),
              token_budget: Number(params?.[8] ?? 1000000),
              budget_inr: String(params?.[2]),
              blocked_topics: params?.[3] as string[],
              routing_policy: String(params?.[4]),
              default_provider: String(params?.[5]),
              created_at: new Date("2026-12-26T12:00:00.000Z")
            }
          ],
          rowCount: 1
        };
      }
      if (text.includes("app_authenticate_api_key")) {
        if (params?.[0] !== storedHash) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              api_key_id: "33333333-3333-4333-8333-333333333333",
              team_id: "22222222-2222-4222-8222-222222222222",
              key_hash: storedHash,
              key_prefix: "tmt_prefix12",
              active,
              revoked_at: revokedAt,
              key_rpm_limit: 90,
              team_name: "eval-test",
              rpm_limit: 90,
              token_budget: 1000000,
              budget_inr: "250.5000",
              blocked_topics: ["politics"],
              routing_policy: "balanced",
              default_provider: "groq"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const repo = createTeamRepository(async (fn) =>
      fn({ query: queryMock as SqlQueryable["query"] })
    );

    const provisioned = await repo.provisionTeam({
      rpmLimit: 90,
      budgetInr: 250.5,
      blockedTopics: ["politics"]
    });

    expect(isValidApiKeyFormat(provisioned.apiKey)).toBe(true);
    expect(capturedProvisionParams).not.toContain(provisioned.apiKey);
    expect(storedHash).toBe(await hashApiKey(provisioned.apiKey));
    expect(provisioned.policy.budgetInr).toBe("250.5000");

    const ok = await repo.authenticateApiKeyHash(storedHash);
    expect(ok.status).toBe("authenticated");

    const bad = await repo.authenticateApiKeyHash("0".repeat(64));
    expect(bad.status).toBe("invalid");

    active = false;
    revokedAt = "2026-12-26T12:05:00.000Z";
    const revoked = await repo.authenticateApiKeyHash(storedHash);
    expect(revoked.status).toBe("revoked");
  });
});
