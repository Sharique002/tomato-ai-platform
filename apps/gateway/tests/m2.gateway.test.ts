import { describe, expect, it, vi } from "vitest";
import {
  OpenAiErrorEnvelopeSchema,
  type ProviderId,
  type RoutingPolicy
} from "@tomato-ai/contracts";
import {
  extractApiKeyPrefix,
  generateApiKey,
  hashApiKey,
  type ProvisionTeamInput,
  type TeamRepository
} from "@tomato-ai/db";
import { ProviderCircuitBreaker, ProviderLatencyTracker } from "@tomato-ai/providers";
import { createApp } from "../src/app";

const TEST_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_m2_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m2-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m2_token_123456",
  RETRY_MAX_ATTEMPTS: "2"
};

function createTestRepo(): TeamRepository {
  const rows = new Map<
    string,
    {
      teamId: string;
      apiKeyId: string;
      keyPrefix: string;
      policy: {
        name: string;
        rpmLimit: number;
        budgetInr: string;
        blockedTopics: string[];
        routingPolicy: RoutingPolicy;
        defaultProvider: ProviderId;
      };
    }
  >();

  return {
    async provisionTeam(input: ProvisionTeamInput = {}) {
      const apiKey = generateApiKey();
      const keyHash = await hashApiKey(apiKey);
      const teamId = crypto.randomUUID();
      const apiKeyId = crypto.randomUUID();
      const keyPrefix = extractApiKeyPrefix(apiKey);
      const policy = {
        name: input.name ?? "m2-team",
        rpmLimit: input.rpmLimit ?? 60,
        budgetInr: "500.0000",
        blockedTopics: [],
        routingPolicy: input.routingPolicy ?? "balanced",
        defaultProvider: input.defaultProvider ?? "groq"
      };
      rows.set(keyHash, { teamId, apiKeyId, keyPrefix, policy });
      return { teamId, apiKeyId, keyPrefix, apiKey, policy, createdAt: new Date().toISOString() };
    },
    async authenticateApiKeyHash(keyHash) {
      const entry = rows.get(keyHash);
      if (!entry) return { status: "invalid" };
      return { status: "authenticated", ...entry };
    },
    async getTeamById() {
      return null;
    },
    async listApiKeysForTeam() {
      return [];
    },
    async revokeApiKey() {
      return false;
    }
  };
}

function okResponse(model: string) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-m2-gw",
      object: "chat.completion",
      created: 1_766_752_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

describe("Gateway M2: chaos header, routing policies, fallback, and diagnostic headers", () => {
  it("handles X-Tomato-Chaos in both directions without polluting breaker state or subsequent requests", async () => {
    const repo = createTestRepo();
    const groqTeam = await repo.provisionTeam({ defaultProvider: "groq", routingPolicy: "best_quality" });
    const cfTeam = await repo.provisionTeam({ defaultProvider: "cloudflare-workers-ai", routingPolicy: "cheapest" });
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 1 });
    const groqCalls: string[] = [];
    const cfCalls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const model = String(JSON.parse(String(init?.body)).model);
      if (url.includes("api.groq.com")) {
        groqCalls.push(model);
        return okResponse(model);
      }
      cfCalls.push(model);
      return okResponse(model);
    });

    const app = createApp({
      teamRepository: repo,
      circuitBreaker: breaker,
      fetchImpl: fetchMock,
      routingConfig: {
        costProfiles: [
          {
            provider: "groq",
            model: "openai/gpt-oss-20b",
            inputCostPerMillionUsd: 0.5,
            outputCostPerMillionUsd: 1.0,
            source: "test-fixture",
            lastVerified: "2026-12-26"
          },
          {
            provider: "cloudflare-workers-ai",
            model: "@cf/zai-org/glm-4.7-flash",
            inputCostPerMillionUsd: 0.1,
            outputCostPerMillionUsd: 0.2,
            source: "test-fixture",
            lastVerified: "2026-12-26"
          }
        ]
      }
    });

    const c1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${groqTeam.apiKey}`,
          "x-tomato-chaos": "fail-provider=groq"
        },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(c1.status).toBe(200);
    expect(c1.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(c1.headers.get("x-tomato-model")).toBe("@cf/zai-org/glm-4.7-flash");
    expect(c1.headers.get("x-tomato-routing-mode")).toBe("team_policy");
    expect(c1.headers.get("x-tomato-routing-policy")).toBe("best_quality");
    expect(c1.headers.get("x-tomato-fallback-count")).toBe("1");
    expect(c1.headers.get("x-tomato-retry-count")).toBe("0");
    expect(groqCalls).toHaveLength(0);
    expect(cfCalls).toHaveLength(1);
    expect(breaker.getSnapshot("groq").state).toBe("CLOSED");

    const normal1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${groqTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(normal1.status).toBe(200);
    expect(normal1.headers.get("x-tomato-provider")).toBe("groq");
    expect(normal1.headers.get("x-tomato-fallback-count")).toBe("0");
    expect(groqCalls).toHaveLength(1);

    const c2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfTeam.apiKey}`,
          "x-tomato-chaos": "fail-provider=cloudflare-workers-ai"
        },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(c2.status).toBe(200);
    expect(c2.headers.get("x-tomato-provider")).toBe("groq");
    expect(c2.headers.get("x-tomato-routing-policy")).toBe("cheapest");
    expect(c2.headers.get("x-tomato-fallback-count")).toBe("1");
    expect(cfCalls).toHaveLength(1);
    expect(breaker.getSnapshot("cloudflare-workers-ai").state).toBe("CLOSED");

    const normal2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(normal2.status).toBe(200);
    expect(normal2.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(cfCalls).toHaveLength(2);
  });

  it("rejects invalid X-Tomato-Chaos provider names and refuses silent switch on explicit models", async () => {
    const repo = createTestRepo();
    const team = await repo.provisionTeam();
    const app = createApp({ teamRepository: repo, fetchImpl: async () => okResponse("openai/gpt-oss-20b") });

    const invalidChaos = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${team.apiKey}`,
          "x-tomato-chaos": "fail-provider=unknown-vendor"
        },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(invalidChaos.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await invalidChaos.json()).error.code).toBe("invalid_chaos_header");

    const explicitChaos = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${team.apiKey}`,
          "x-tomato-chaos": "fail-provider=groq"
        },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      TEST_ENV
    );
    expect(explicitChaos.status).toBe(503);
    expect(OpenAiErrorEnvelopeSchema.parse(await explicitChaos.json()).error.code).toBe("chaos_injected_failure");
  });

  it("uses EWMA latency for fastest routing and streams fallback cleanly on pre-first-event failure", async () => {
    const repo = createTestRepo();
    const fastTeam = await repo.provisionTeam({ routingPolicy: "fastest" });
    const latency = new ProviderLatencyTracker(0.5);
    latency.record("groq", 450);
    latency.record("cloudflare-workers-ai", 90);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; model: string };
      if (!body.stream) return okResponse(body.model);
      if (url.includes("api.cloudflare.com")) {
        return new Response(JSON.stringify({ error: { message: "transient 503" } }), { status: 503 });
      }
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"sg-1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    });

    const app = createApp({
      teamRepository: repo,
      latencyTracker: latency,
      fetchImpl: fetchMock,
      retryPolicy: { maxAttempts: 1 },
      sleep: async () => {}
    });

    const fastRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fastTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(fastRes.status).toBe(200);
    expect(fastRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(fastRes.headers.get("x-tomato-routing-policy")).toBe("fastest");

    const streamFallbackRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fastTeam.apiKey}` },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] })
      },
      TEST_ENV
    );
    expect(streamFallbackRes.status).toBe(200);
    expect(streamFallbackRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(streamFallbackRes.headers.get("x-tomato-provider")).toBe("groq");
    expect(streamFallbackRes.headers.get("x-tomato-fallback-count")).toBe("1");
    expect(await streamFallbackRes.text()).toContain("data: [DONE]\n\n");
  });
});
