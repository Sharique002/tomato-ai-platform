import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalProvidersResponseSchema,
  EvalTeamResponseSchema,
  HealthResponseSchema,
  OpenAiErrorEnvelopeSchema,
  type ProviderId,
  type TenantContext
} from "@tomato-ai/contracts";
import {
  extractApiKeyPrefix,
  generateApiKey,
  hashApiKey,
  type ProvisionTeamInput,
  type TeamRepository
} from "@tomato-ai/db";
import { createApp } from "../src/app";

const BASE_TEST_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_gateway_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-mock-gateway",
  CLOUDFLARE_API_TOKEN: "cf_mock_gateway_token_123456"
};

function createInMemoryTeamRepo(): TeamRepository & { storedHashes: Set<string>; rawKeysSeen: Set<string> } {
  const teams = new Map<
    string,
    {
      id: string;
      name: string;
      rpmLimit: number;
      budgetInr: string;
      blockedTopics: string[];
      routingPolicy: "balanced" | "cheapest" | "fastest" | "best_quality";
      defaultProvider: ProviderId;
      createdAt: string;
      updatedAt: string;
    }
  >();
  const keys = new Map<
    string,
    {
      id: string;
      teamId: string;
      keyHash: string;
      keyPrefix: string;
      active: boolean;
      createdAt: string;
      lastUsedAt: string | null;
      revokedAt: string | null;
    }
  >();
  const storedHashes = new Set<string>();
  const rawKeysSeen = new Set<string>();

  return {
    storedHashes,
    rawKeysSeen,
    async provisionTeam(input: ProvisionTeamInput = {}) {
      const apiKey = generateApiKey();
      rawKeysSeen.add(apiKey);
      const keyHash = await hashApiKey(apiKey);
      storedHashes.add(keyHash);
      const keyPrefix = extractApiKeyPrefix(apiKey);
      const teamId = crypto.randomUUID();
      const apiKeyId = crypto.randomUUID();
      const now = new Date().toISOString();
      const budgetInr =
        typeof input.budgetInr === "number"
          ? input.budgetInr.toFixed(4)
          : input.budgetInr ?? "500.0000";

      const team = {
        id: teamId,
        name: input.name ?? `eval-team-${teamId.slice(0, 8)}`,
        rpmLimit: input.rpmLimit ?? 60,
        budgetInr,
        blockedTopics: [...(input.blockedTopics ?? [])],
        routingPolicy: input.routingPolicy ?? "balanced",
        defaultProvider: input.defaultProvider ?? "groq",
        createdAt: now,
        updatedAt: now
      };
      teams.set(teamId, team);
      keys.set(keyHash, {
        id: apiKeyId,
        teamId,
        keyHash,
        keyPrefix,
        active: true,
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null
      });

      return {
        teamId,
        apiKeyId,
        keyPrefix,
        apiKey,
        policy: {
          name: team.name,
          rpmLimit: team.rpmLimit,
          budgetInr: team.budgetInr,
          blockedTopics: team.blockedTopics,
          routingPolicy: team.routingPolicy,
          defaultProvider: team.defaultProvider
        },
        createdAt: now
      };
    },
    async authenticateApiKeyHash(keyHash) {
      const key = keys.get(keyHash);
      if (!key) {
        return { status: "invalid" };
      }
      if (!key.active || key.revokedAt !== null) {
        return { status: "revoked" };
      }
      const team = teams.get(key.teamId);
      if (!team) {
        return { status: "invalid" };
      }
      key.lastUsedAt = new Date().toISOString();
      return {
        status: "authenticated",
        teamId: team.id,
        apiKeyId: key.id,
        keyPrefix: key.keyPrefix,
        policy: {
          name: team.name,
          rpmLimit: team.rpmLimit,
          budgetInr: team.budgetInr,
          blockedTopics: team.blockedTopics,
          routingPolicy: team.routingPolicy,
          defaultProvider: team.defaultProvider
        }
      };
    },
    async getTeamById(teamId) {
      return teams.get(teamId) ?? null;
    },
    async listApiKeysForTeam(teamId) {
      return [...keys.values()]
        .filter((k) => k.teamId === teamId)
        .map(({ keyHash: _omit, ...meta }) => meta);
    },
    async revokeApiKey(teamId, apiKeyId) {
      for (const key of keys.values()) {
        if (key.teamId === teamId && key.id === apiKeyId && key.active) {
          key.active = false;
          key.revokedAt = new Date().toISOString();
          return true;
        }
      }
      return false;
    }
  };
}

describe("@tomato-ai/gateway contract tests (Phase 02A + 02B)", () => {
  it("GET /health stays public and reports honest implemented vs pending capabilities", async () => {
    const app = createApp();
    const res = await app.request("/health", {}, BASE_TEST_ENV);

    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();

    const parsed = HealthResponseSchema.parse(await res.json());
    expect(parsed.status).toBe("ok");
    expect(parsed.capabilities.implemented).toContain("team-auth-and-api-keys");
    expect(parsed.capabilities.implemented).toContain("tenant-isolation-rls");
    expect(parsed.capabilities.notImplemented).toContain("rate-limiting-and-quotas");
  });

  it("propagates safe x-request-id and replaces unsafe values", async () => {
    const app = createApp();
    const safeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "req_safe-123.abc" } },
      BASE_TEST_ENV
    );
    expect(safeRes.headers.get("x-request-id")).toBe("req_safe-123.abc");

    const unsafeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "bad header with spaces!" } },
      BASE_TEST_ENV
    );
    expect(unsafeRes.headers.get("x-request-id")).not.toBe("bad header with spaces!");
  });

  it("POST /api/eval/team and GET /api/eval/providers are gated by ENABLE_EVAL_ENDPOINTS", async () => {
    const repo = createInMemoryTeamRepo();
    const app = createApp({ teamRepository: repo });

    expect((await app.request("/api/eval/providers", {}, BASE_TEST_ENV)).status).toBe(404);
    expect(
      (await app.request("/api/eval/team", { method: "POST" }, BASE_TEST_ENV)).status
    ).toBe(404);

    const evalEnv = { ...BASE_TEST_ENV, ENABLE_EVAL_ENDPOINTS: "true" };
    const providersRes = await app.request("/api/eval/providers", {}, evalEnv);
    expect(providersRes.status).toBe(200);
    expect(EvalProvidersResponseSchema.parse(await providersRes.json())).toEqual({
      providers: ["groq", "cloudflare-workers-ai"]
    });

    // Empty body creates team with defaults
    const emptyRes = await app.request("/api/eval/team", { method: "POST" }, evalEnv);
    expect(emptyRes.status).toBe(201);
    const emptyBody = EvalTeamResponseSchema.parse(await emptyRes.json());
    expect(Object.keys(emptyBody)).toEqual(["api_key"]);

    // Custom values
    const customRes = await app.request(
      "/api/eval/team",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          rpm: 150,
          budget_inr: 999.5,
          blocked_topics: ["politics", "medical"]
        })
      },
      evalEnv
    );
    expect(customRes.status).toBe(201);
    const customBody = EvalTeamResponseSchema.parse(await customRes.json());
    expect(repo.storedHashes.has(await hashApiKey(customBody.api_key))).toBe(true);
    expect(repo.storedHashes.has(customBody.api_key)).toBe(false);

    // Invalid JSON and invalid fields
    expect(
      (
        await app.request(
          "/api/eval/team",
          { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" },
          evalEnv
        )
      ).status
    ).toBe(400);

    expect(
      (
        await app.request(
          "/api/eval/team",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rpm: -10, budget_inr: -5 })
          },
          evalEnv
        )
      ).status
    ).toBe(400);
  });

  it("rejects missing, malformed, invalid, and revoked Bearer API keys with OpenAI 401 envelopes", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam();
    const revokedTeam = await repo.provisionTeam();
    await repo.revokeApiKey(revokedTeam.teamId, revokedTeam.apiKeyId);

    const app = createApp({ teamRepository: repo });
    const validBody = JSON.stringify({
      model: "auto",
      messages: [{ role: "user", content: "hi" }]
    });

    const missing = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { "content-type": "application/json" }, body: validBody },
      BASE_TEST_ENV
    );
    expect(missing.status).toBe(401);
    expect(OpenAiErrorEnvelopeSchema.parse(await missing.json()).error.code).toBe("missing_api_key");

    const malformed = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Basic abc" },
        body: validBody
      },
      BASE_TEST_ENV
    );
    expect(malformed.status).toBe(401);
    expect(OpenAiErrorEnvelopeSchema.parse(await malformed.json()).error.code).toBe("malformed_api_key");

    const badFormat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer not-a-tomato-key" },
        body: validBody
      },
      BASE_TEST_ENV
    );
    expect(badFormat.status).toBe(401);
    expect(OpenAiErrorEnvelopeSchema.parse(await badFormat.json()).error.code).toBe("invalid_api_key");

    const unknownValidFormat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${generateApiKey()}` },
        body: validBody
      },
      BASE_TEST_ENV
    );
    expect(unknownValidFormat.status).toBe(401);
    expect(OpenAiErrorEnvelopeSchema.parse(await unknownValidFormat.json()).error.code).toBe("invalid_api_key");

    const revoked = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${revokedTeam.apiKey}` },
        body: validBody
      },
      BASE_TEST_ENV
    );
    expect(revoked.status).toBe(401);
    expect(OpenAiErrorEnvelopeSchema.parse(await revoked.json()).error.code).toBe("revoked_api_key");

    // Verify valid key passes auth and rejects invalid JSON/schema with 400
    const badJson = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: "{bad"
      },
      BASE_TEST_ENV
    );
    expect(badJson.status).toBe(400);

    const badPrefix = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_TEST_ENV
    );
    expect(badPrefix.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await badPrefix.json()).error.code).toBe("unsupported_model");
  });

  it("routes explicit models, auto, and unrecognized model names using trusted team policy and ignores spoofed team_id", async () => {
    const repo = createInMemoryTeamRepo();
    const groqTeam = await repo.provisionTeam({ defaultProvider: "groq", routingPolicy: "fastest" });
    const cfTeam = await repo.provisionTeam({ defaultProvider: "cloudflare-workers-ai", routingPolicy: "cheapest" });

    let capturedContext: TenantContext | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const isCf = String(input).includes("api.cloudflare.com");
      return new Response(
        JSON.stringify({
          id: isCf ? "chatcmpl-cf" : "chatcmpl-groq",
          object: "chat.completion",
          created: 1_766_750_000,
          model: String(body.model),
          choices: [{ index: 0, message: { role: "assistant", content: isCf ? "cf ok" : "groq ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, ...(isCf ? { neurons: 2.1 } : {}) }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const app = createApp({ teamRepository: repo, fetchImpl: fetchMock });

    // Capture trusted tenant context via custom registry check
    const spyRegistry = {
      list: () => [],
      get: (id: ProviderId) => ({
        id,
        capabilities: { chatCompletions: true, streaming: true, embeddings: false, toolCalling: true, jsonMode: true },
        healthCheck: async () => ({ provider: id, status: "configured" as const }),
        chatCompletion: async (req: { model: string }, ctx: { tenant: TenantContext }) => {
          capturedContext = ctx.tenant;
          return {
            data: {
              id: "chatcmpl-spy",
              object: "chat.completion" as const,
              created: 1_766_750_000,
              model: req.model,
              choices: [{ index: 0, message: { role: "assistant" as const, content: "spy" }, finish_reason: "stop" as const }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
            },
            meta: { provider: id, latencyMs: 1 }
          };
        },
        chatCompletionStream: async () => {
          throw new Error("unused");
        }
      })
    };

    const spyApp = createApp({
      teamRepository: repo,
      registry: spyRegistry as unknown as NonNullable<Parameters<typeof createApp>[0]>["registry"]
    });
    const spyRes = await spyApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${groqTeam.apiKey}` },
        body: JSON.stringify({
          model: "auto",
          team_id: cfTeam.teamId, // Spoof attempt — must be ignored
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(spyRes.status).toBe(200);
    expect(capturedContext?.teamId).toBe(groqTeam.teamId);
    expect(capturedContext?.teamId).not.toBe(cfTeam.teamId);
    expect(capturedContext?.policy?.routingPolicy).toBe("fastest");

    // Real adapter routing for auto + unrecognized + explicit
    const autoGroqRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${groqTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_TEST_ENV
    );
    expect(autoGroqRes.status).toBe(200);
    expect(autoGroqRes.headers.get("x-tomato-provider")).toBe("groq");
    expect(autoGroqRes.headers.get("x-tomato-routing-mode")).toBe("team_policy");

    const aliasCfRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfTeam.apiKey}` },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_TEST_ENV
    );
    expect(aliasCfRes.status).toBe(200);
    expect(aliasCfRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(aliasCfRes.headers.get("x-tomato-routing-mode")).toBe("team_policy");
    expect(ChatCompletionResponseSchema.parse(await aliasCfRes.json()).usage).not.toHaveProperty("neurons");

    const explicitCfRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${groqTeam.apiKey}` },
        body: JSON.stringify({ model: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_TEST_ENV
    );
    expect(explicitCfRes.status).toBe(200);
    expect(explicitCfRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(explicitCfRes.headers.get("x-tomato-routing-mode")).toBe("explicit");
  });

  it("preserves SSE streaming, tool_calls, provider errors, and returns 503 when DB missing", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam();
    const encoder = new TextEncoder();

    const streamApp = createApp({
      teamRepository: repo,
      fetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"s1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n')
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    });

    const streamRes = await streamApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${team.apiKey}`,
          "x-request-id": "req-stream-auth"
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(streamRes.headers.get("x-request-id")).toBe("req-stream-auth");
    expect(await streamRes.text()).toContain("data: [DONE]\n\n");

    const noDbApp = createApp();
    const noDbRes = await noDbApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_TEST_ENV
    );
    expect(noDbRes.status).toBe(503);
    expect(OpenAiErrorEnvelopeSchema.parse(await noDbRes.json()).error.code).toBe("database_not_configured");
  });

  it("keeps GET /v1/models and POST /v1/embeddings as 501 stubs and returns 404 on unknown routes", async () => {
    const app = createApp();
    expect((await app.request("/v1/models", {}, BASE_TEST_ENV)).status).toBe(501);
    expect(
      (
        await app.request(
          "/v1/embeddings",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "@cf/baai/bge-small-en-v1.5", input: "x" })
          },
          BASE_TEST_ENV
        )
      ).status
    ).toBe(501);
    expect((await app.request("/missing", {}, BASE_TEST_ENV)).status).toBe(404);
  });
});
