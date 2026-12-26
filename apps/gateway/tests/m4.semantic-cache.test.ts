import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  SemanticCacheStatsSchema
} from "@tomato-ai/contracts";
import { getUtcMonthPeriodStart } from "@tomato-ai/db";
import { ProviderAdapterError, ProviderCircuitBreaker } from "@tomato-ai/providers";
import { createApp } from "../src/app";
import { createInMemorySemanticCacheRepo } from "./in-memory-cache";
import { createInMemoryTeamRepo } from "./in-memory-repo";

const BASE_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_m4_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m4-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m4_token_123456",
  SEMANTIC_CACHE_ENABLED: "true",
  SEMANTIC_CACHE_SIMILARITY_THRESHOLD: "0.92",
  SEMANTIC_CACHE_TTL_SECONDS: "300"
};

/** Unit vector in R^384 with cosine similarity cos(theta) relative to e_0. */
function vecAtCosine(cosSim: number): number[] {
  const sinSim = Math.sqrt(Math.max(0, 1 - cosSim * cosSim));
  const vec = new Array<number>(384).fill(0);
  vec[0] = cosSim;
  vec[1] = sinSim;
  return vec;
}

function embeddingResponse(vec: number[]) {
  return new Response(
    JSON.stringify({
      object: "list",
      model: "@cf/baai/bge-small-en-v1.5",
      data: [{ object: "embedding", index: 0, embedding: vec }],
      usage: { prompt_tokens: 4, total_tokens: 4 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function chatOkResponse(
  model: string,
  content: string,
  options?: { usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null; finishReason?: string }
) {
  const body: Record<string, unknown> = {
    id: `chatcmpl-live-${crypto.randomUUID().slice(0, 8)}`,
    object: "chat.completion",
    created: 1_766_755_000,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: options?.finishReason ?? "stop"
      }
    ]
  };
  if (options?.usage !== null) {
    body.usage = options?.usage ?? { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function sseOkResponse() {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"id":"s1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'
          )
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

describe("Gateway M4: tenant-isolated semantic cache", () => {
  it("handles exact and semantically similar hits without fabricating usage or charging M3/breaker", async () => {
    let nowMs = 1_766_760_000_000;
    const repo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const team = await repo.provisionTeam({
      name: "team-m4-a",
      defaultProvider: "groq",
      tokenBudget: 5000
    });
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 2 });

    // Simulate one failure on groq so we can verify a cache HIT does NOT reset breaker state.
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "transient test failure", "upstream_error", 503, true));
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(1);

    const promptVectors = new Map<string, number[]>([
      ["What is Tomato AI?", vecAtCosine(1.0)],
      ["Can you explain Tomato AI?", vecAtCosine(0.95)] // non-identical, cosine sim = 0.95 >= 0.92
    ]);

    let chatCalls = 0;
    let embedCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url.includes("/ai/v1/embeddings")) {
        embedCalls += 1;
        return embeddingResponse(promptVectors.get(String(body.input)) ?? vecAtCosine(0));
      }
      chatCalls += 1;
      return chatOkResponse(String(body.model), "Tomato AI is an LLM gateway.");
    });

    const app = createApp({
      teamRepository: repo,
      semanticCacheRepository: cacheRepo,
      circuitBreaker: breaker,
      fetchImpl,
      clock: () => nowMs
    });

    // 1. First request -> MISS -> calls upstream chat & stores sanitized response
    const res1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "What is Tomato AI?" }]
        })
      },
      BASE_ENV
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-tomato-cache")).toBe("MISS");
    const json1 = ChatCompletionResponseSchema.parse(await res1.json());
    expect(json1.usage?.total_tokens).toBe(12);
    expect(chatCalls).toBe(1);
    expect(embedCalls).toBe(1);

    // Ensure raw prompt is never persisted in the cache entry
    expect(JSON.stringify(cacheRepo.entries)).not.toContain("What is Tomato AI?");
    expect(JSON.stringify(cacheRepo.entries)).not.toContain("prompt_tokens");

    // Breaker reset from the genuine upstream call; set failure count = 1 again before HIT check
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "transient test failure", "upstream_error", 503, true));
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(1);

    const periodAfterMiss = await repo.getUsagePeriod(team.teamId, getUtcMonthPeriodStart(nowMs));
    expect(periodAfterMiss?.tokensUsed).toBe(12);
    expect(periodAfterMiss?.tokensReserved).toBe(0);

    // 2. Semantically similar prompt (different text, cosine sim 0.95 >= 0.92) -> HIT
    nowMs += 5_000;
    const res2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "Can you explain Tomato AI?" }]
        })
      },
      BASE_ENV
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-tomato-cache")).toBe("HIT");
    expect(res2.headers.get("x-tomato-provider")).toBe("groq");
    expect(res2.headers.get("x-tomato-model")).toBe("openai/gpt-oss-20b");
    expect(res2.headers.get("x-tomato-fallback-count")).toBe("0");
    expect(res2.headers.get("x-tomato-retry-count")).toBe("0");
    const json2 = ChatCompletionResponseSchema.parse(await res2.json());
    expect(json2.id).toMatch(/^chatcmpl_cache_/);
    expect(json2.id).not.toBe(json1.id);
    expect(json2.created).toBe(Math.floor(nowMs / 1000));
    expect(json2.usage).toBeUndefined();
    expect(json2.choices[0]?.message.content).toBe("Tomato AI is an LLM gateway.");
    expect(chatCalls).toBe(1); // No upstream chat call
    expect(embedCalls).toBe(2);

    // M3 budget & M2 breaker untouched on HIT
    const periodAfterHit = await repo.getUsagePeriod(team.teamId, getUtcMonthPeriodStart(nowMs));
    expect(periodAfterHit?.tokensUsed).toBe(12);
    expect(periodAfterHit?.tokensReserved).toBe(0);
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(1);

    // 3. Exact hit after another 1s
    nowMs += 1_000;
    const res3 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "What is Tomato AI?" }]
        })
      },
      BASE_ENV
    );
    expect(res3.headers.get("x-tomato-cache")).toBe("HIT");
    expect(chatCalls).toBe(1);
    expect(cacheRepo.entries[0]?.hitCount).toBe(2);

    // Check GET /api/cache/stats -> 2 hits, 1 miss, 1 write -> hit_rate = 2/3
    const statsRes = await app.request(
      "/api/cache/stats",
      { headers: { authorization: `Bearer ${team.apiKey}` } },
      BASE_ENV
    );
    expect(statsRes.status).toBe(200);
    const stats = SemanticCacheStatsSchema.parse(await statsRes.json());
    expect(stats.hits).toBe(2);
    expect(stats.misses).toBe(1);
    expect(stats.writes).toBe(1);
    expect(stats.hit_rate).toBeCloseTo(2 / 3, 6);
  });

  it("enforces similarity threshold boundary, TTL expiry, context fingerprint, and tenant isolation", async () => {
    let nowMs = 1_766_760_000_000;
    const repo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const teamA = await repo.provisionTeam({ name: "team-a", defaultProvider: "groq" });
    const teamB = await repo.provisionTeam({ name: "team-b", defaultProvider: "groq" });

    const vectors = new Map<string, number[]>([
      ["base", vecAtCosine(1.0)],
      ["below-threshold", vecAtCosine(0.919)],
      ["at-threshold", vecAtCosine(0.92)]
    ]);

    let chatCalls = 0;
    const app = createApp({
      teamRepository: repo,
      semanticCacheRepository: cacheRepo,
      clock: () => nowMs,
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (String(input).includes("/ai/v1/embeddings")) {
          return embeddingResponse(vectors.get(String(body.input)) ?? vecAtCosine(0));
        }
        chatCalls += 1;
        return chatOkResponse(String(body.model), `reply-${chatCalls}`);
      }
    });

    // Seed Team A
    const rSeed = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.2, messages: [{ role: "user", content: "base" }] })
      },
      BASE_ENV
    );
    expect(rSeed.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(1);

    // 0.919 < 0.92 -> MISS
    const rBelow = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.2, messages: [{ role: "user", content: "below-threshold" }] })
      },
      BASE_ENV
    );
    expect(rBelow.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(2);

    // Team B querying identical vector -> MISS (tenant isolation)
    const rTeamB = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamB.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.2, messages: [{ role: "user", content: "base" }] })
      },
      BASE_ENV
    );
    expect(rTeamB.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(3);

    // Different temperature -> different context fingerprint -> MISS
    const rTemp = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.9, messages: [{ role: "user", content: "base" }] })
      },
      BASE_ENV
    );
    expect(rTemp.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(4);

    // Exact boundary 0.92 >= 0.92 -> HIT
    const rAt = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.2, messages: [{ role: "user", content: "at-threshold" }] })
      },
      BASE_ENV
    );
    expect(rAt.headers.get("x-tomato-cache")).toBe("HIT");
    expect(chatCalls).toBe(4);

    // Advance past 300s TTL -> MISS
    nowMs += 301_000;
    const rExpired = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", temperature: 0.2, messages: [{ role: "user", content: "base" }] })
      },
      BASE_ENV
    );
    expect(rExpired.headers.get("x-tomato-cache")).toBe("MISS");
    expect(chatCalls).toBe(5);
  });

  it("validates cache config, supports disabled mode, and fails open on embedding 429/timeout or cache backend errors", async () => {
    const repo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const team = await repo.provisionTeam({ name: "team-failopen", defaultProvider: "groq" });

    let embedMode: "429" | "timeout" = "429";
    let embedCalls = 0;
    const app = createApp({
      teamRepository: repo,
      semanticCacheRepository: cacheRepo,
      fetchImpl: async (input, init) => {
        if (String(input).includes("/ai/v1/embeddings")) {
          embedCalls += 1;
          if (embedMode === "429") {
            return new Response(JSON.stringify({ errors: [{ message: "quota exhausted" }] }), { status: 429 });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return chatOkResponse("openai/gpt-oss-20b", "fallback live ok");
      }
    });

    // Invalid configs return 503 invalid_cache_config
    for (const badEnv of [
      { ...BASE_ENV, SEMANTIC_CACHE_ENABLED: "yes" },
      { ...BASE_ENV, SEMANTIC_CACHE_SIMILARITY_THRESHOLD: "0.1" },
      { ...BASE_ENV, SEMANTIC_CACHE_TTL_SECONDS: "0" }
    ]) {
      const badRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
          body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
        },
        badEnv
      );
      expect(badRes.status).toBe(503);
      expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe("invalid_cache_config");
    }

    // Disabled mode skips embedding completely
    const disabledRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      { ...BASE_ENV, SEMANTIC_CACHE_ENABLED: "false" }
    );
    expect(disabledRes.status).toBe(200);
    expect(disabledRes.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(embedCalls).toBe(0);

    // Embedding 429 quota exhaustion fails open
    const quotaRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_ENV
    );
    expect(quotaRes.status).toBe(200);
    expect(quotaRes.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(embedCalls).toBe(1);

    // Embedding timeout fails open
    embedMode = "timeout";
    const timeoutRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      { ...BASE_ENV, PROVIDER_TIMEOUT_MS: "40" }
    );
    expect(timeoutRes.status).toBe(200);
    expect(timeoutRes.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(embedCalls).toBe(2);

    const stats = await cacheRepo.getStats(team.teamId);
    expect(stats.embedding_errors).toBe(2);
    expect(stats.misses).toBe(0);

    // Lookup DB failure also fails open
    const flakyCache = createInMemorySemanticCacheRepo();
    flakyCache.lookup = async () => {
      throw new Error("db down");
    };
    const appFlaky = createApp({
      teamRepository: repo,
      semanticCacheRepository: flakyCache,
      fetchImpl: async (input) => {
        if (String(input).includes("/ai/v1/embeddings")) {
          return embeddingResponse(vecAtCosine(1.0));
        }
        return chatOkResponse("openai/gpt-oss-20b", "still served");
      }
    });
    const flakyRes = await appFlaky.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_ENV
    );
    expect(flakyRes.status).toBe(200);
    expect(flakyRes.headers.get("x-tomato-cache")).toBe("BYPASS");
  });

  it("bypasses streaming, tools, multi-turn, personalized, oversized, PII, and chaos requests; skips storing failures", async () => {
    const repo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const team = await repo.provisionTeam({ name: "team-bypass", defaultProvider: "groq" });

    let chatShouldFail = false;
    let chatEmpty = false;
    const app = createApp({
      teamRepository: repo,
      semanticCacheRepository: cacheRepo,
      retryPolicy: { maxAttempts: 1 },
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (String(input).includes("/ai/v1/embeddings")) {
          return embeddingResponse(vecAtCosine(1.0));
        }
        if (body.stream) return sseOkResponse();
        if (chatShouldFail) {
          return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 400 });
        }
        if (chatEmpty) {
          return chatOkResponse("openai/gpt-oss-20b", "   ");
        }
        return chatOkResponse(String(body.model), "ok");
      }
    });

    const bypassPayloads: Record<string, unknown>[] = [
      { model: "groq/openai/gpt-oss-20b", stream: true, messages: [{ role: "user", content: "hi" }] },
      {
        model: "groq/openai/gpt-oss-20b",
        tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
        messages: [{ role: "user", content: "hi" }]
      },
      {
        model: "groq/openai/gpt-oss-20b",
        messages: [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "q2" }
        ]
      },
      { model: "groq/openai/gpt-oss-20b", user: "cust-42", messages: [{ role: "user", content: "hi" }] },
      { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "x".repeat(8200) }] },
      { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "Email me at alice@example.com" }] },
      { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "Call +91 98765 43210" }] },
      { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "Aadhaar 1234 5678 9012" }] },
      { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "PAN ABCDE1234F" }] }
    ];

    for (const payload of bypassPayloads) {
      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
          body: JSON.stringify(payload)
        },
        BASE_ENV
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-tomato-cache")).toBe("BYPASS");
    }

    // Chaos header bypasses cache
    const chaosRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${team.apiKey}`,
          "x-tomato-chaos": "fail-provider=groq"
        },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      },
      BASE_ENV
    );
    expect(chaosRes.status).toBe(200);
    expect(chaosRes.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(chaosRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");

    // Failed and empty responses are NOT stored
    chatShouldFail = true;
    const failRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "fail me" }] })
      },
      BASE_ENV
    );
    expect(failRes.status).toBe(400);
    chatShouldFail = false;

    chatEmpty = true;
    const emptyRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "empty me" }] })
      },
      BASE_ENV
    );
    expect(emptyRes.status).toBe(200);
    expect(cacheRepo.entries).toHaveLength(0);

    // Bypasses must NOT count as misses in hit_rate
    const statsRes = await app.request(
      "/api/cache/stats",
      { headers: { authorization: `Bearer ${team.apiKey}` } },
      BASE_ENV
    );
    const stats = SemanticCacheStatsSchema.parse(await statsRes.json());
    expect(stats.bypasses).toBe(bypassPayloads.length + 1);
    expect(stats.misses).toBe(2);
    expect(stats.writes).toBe(0);
    expect(stats.hit_rate).toBe(0);

    // Unauthenticated GET /api/cache/stats returns 401
    expect((await app.request("/api/cache/stats", {}, BASE_ENV)).status).toBe(401);
  });
});
