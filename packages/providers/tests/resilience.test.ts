import { describe, expect, it, vi } from "vitest";
import {
  ProviderAdapterError,
  ProviderCircuitBreaker,
  ProviderLatencyTracker,
  ProviderRegistry,
  computeBackoffDelayMs,
  createCloudflareWorkersAiAdapter,
  createGroqAdapter,
  estimateCandidateCostUsd,
  estimateRequestTokens,
  executeChatWithResilience,
  executeStreamWithResilience,
  parseChaosHeader,
  rankPolicyCandidates,
  type ProviderCostProfile,
  type ProviderModelCandidate
} from "../src/index";

const CANDIDATES: ProviderModelCandidate[] = [
  { provider: "groq", model: "openai/gpt-oss-20b" },
  { provider: "cloudflare-workers-ai", model: "@cf/zai-org/glm-4.7-flash" }
];

const TEST_CONTEXT = {
  tenant: { teamId: "team-m2", requestId: "req-m2-001" }
};

const TEST_REQ = {
  model: "auto",
  messages: [{ role: "user" as const, content: "Hello routing engine" }],
  max_completion_tokens: 100,
  stream: false
};

// Explicitly fake test-only unit cost fixtures (NOT real vendor prices).
const TEST_COST_PROFILES: ProviderCostProfile[] = [
  {
    provider: "groq",
    model: "openai/gpt-oss-20b",
    inputCostPerMillionUsd: 0.5,
    outputCostPerMillionUsd: 1.0,
    source: "unit-test-fixture",
    lastVerified: "2026-12-26"
  },
  {
    provider: "cloudflare-workers-ai",
    model: "@cf/zai-org/glm-4.7-flash",
    inputCostPerMillionUsd: 0.1,
    outputCostPerMillionUsd: 0.2,
    source: "unit-test-fixture",
    lastVerified: "2026-12-26"
  }
];

function okJsonResponse(provider: "groq" | "cloudflare-workers-ai", model: string, text = "ok") {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${provider}`,
      object: "chat.completion",
      created: 1_766_751_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

describe("M2 routing decision engine", () => {
  it("cheapest selects lowest estimated cost when cost profiles are configured", () => {
    const tokens = estimateRequestTokens(TEST_REQ);
    expect(estimateCandidateCostUsd(TEST_COST_PROFILES[1]!, tokens)).toBeLessThan(
      estimateCandidateCostUsd(TEST_COST_PROFILES[0]!, tokens)
    );

    const decision = rankPolicyCandidates({
      policy: "cheapest",
      defaultProvider: "groq",
      available: CANDIDATES,
      request: TEST_REQ,
      config: { costProfiles: TEST_COST_PROFILES }
    });
    expect(decision.costEstimateUsed).toBe(true);
    expect(decision.candidates.map((c) => c.provider)).toEqual([
      "cloudflare-workers-ai",
      "groq"
    ]);
  });

  it("cheapest uses documented deterministic fallback order when cost profiles are missing", () => {
    const decision = rankPolicyCandidates({
      policy: "cheapest",
      defaultProvider: "cloudflare-workers-ai",
      available: CANDIDATES,
      request: TEST_REQ
    });
    expect(decision.costEstimateUsed).toBe(false);
    expect(decision.reason).toBe("missing_cost_profile_default_provider_order");
    expect(decision.candidates.map((c) => c.provider)).toEqual([
      "cloudflare-workers-ai",
      "groq"
    ]);
  });

  it("fastest uses EWMA latency observations and deterministic cold-start order", () => {
    const tracker = new ProviderLatencyTracker(0.5);
    const cold = rankPolicyCandidates({
      policy: "fastest",
      defaultProvider: "cloudflare-workers-ai",
      available: CANDIDATES,
      request: TEST_REQ,
      latencyTracker: tracker
    });
    expect(cold.latencyEstimateUsed).toBe(false);
    expect(cold.reason).toBe("cold_start_default_provider_order");
    expect(cold.candidates.map((c) => c.provider)).toEqual([
      "cloudflare-workers-ai",
      "groq"
    ]);

    tracker.record("groq", 400);
    tracker.record("cloudflare-workers-ai", 100);
    tracker.record("groq", 200);
    expect(tracker.getEstimate("groq")).toBe(300);

    tracker.record("cloudflare-workers-ai", -50);
    expect(tracker.getEstimate("cloudflare-workers-ai")).toBe(100);

    const warm = rankPolicyCandidates({
      policy: "fastest",
      defaultProvider: "groq",
      available: CANDIDATES,
      request: TEST_REQ,
      latencyTracker: tracker
    });
    expect(warm.latencyEstimateUsed).toBe(true);
    expect(warm.candidates.map((c) => c.provider)).toEqual([
      "cloudflare-workers-ai",
      "groq"
    ]);
  });

  it("best_quality uses configured provisional ranking and supports custom overrides", () => {
    const defaultDecision = rankPolicyCandidates({
      policy: "best_quality",
      defaultProvider: "cloudflare-workers-ai",
      available: CANDIDATES,
      request: TEST_REQ
    });
    expect(defaultDecision.reason).toBe("provisional_configured_quality_ranking");
    expect(defaultDecision.candidates[0]?.provider).toBe("groq");

    const customDecision = rankPolicyCandidates({
      policy: "best_quality",
      defaultProvider: "groq",
      available: CANDIDATES,
      request: TEST_REQ,
      config: {
        qualityProfiles: [
          { provider: "groq", rank: 1, source: "provisional_configured_ranking", note: "override" },
          { provider: "cloudflare-workers-ai", rank: 3, source: "provisional_configured_ranking", note: "override" }
        ]
      }
    });
    expect(customDecision.candidates[0]?.provider).toBe("cloudflare-workers-ai");
  });

  it("balanced produces deterministic weighted scoring with tie-break", () => {
    const tracker = new ProviderLatencyTracker(0.5);
    tracker.record("groq", 500);
    tracker.record("cloudflare-workers-ai", 100);

    const d1 = rankPolicyCandidates({
      policy: "balanced",
      defaultProvider: "groq",
      available: CANDIDATES,
      request: TEST_REQ,
      latencyTracker: tracker,
      config: { costProfiles: TEST_COST_PROFILES }
    });
    const d2 = rankPolicyCandidates({
      policy: "balanced",
      defaultProvider: "groq",
      available: CANDIDATES,
      request: TEST_REQ,
      latencyTracker: tracker,
      config: { costProfiles: TEST_COST_PROFILES }
    });
    expect(d1.candidates.map((c) => c.provider)).toEqual([
      "cloudflare-workers-ai",
      "groq"
    ]);
    expect(d1.candidates).toEqual(d2.candidates);
  });

  it("estimateRequestTokens defaults omitted output to 1024, includes framing overhead, and bounds extremes", () => {
    const omitted = estimateRequestTokens({
      messages: [{ role: "user", content: "hi" }]
    });
    expect(omitted.outputTokens).toBe(1024);
    expect(omitted.inputTokens).toBeGreaterThanOrEqual(8);

    const capped = estimateRequestTokens({
      messages: [{ role: "user", content: "a".repeat(600_000) }],
      max_completion_tokens: 100_000
    });
    expect(capped.inputTokens).toBe(128_000);
    expect(capped.outputTokens).toBe(32_768);
  });
});

describe("M2 circuit breaker", () => {
  it("transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED and reopens on half-open failure", () => {
    let now = 1_000;
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 10_000,
      halfOpenMaxProbes: 1,
      clock: () => now
    });
    const err502 = new ProviderAdapterError("groq", "down", "provider_upstream_error", 502, true);

    expect(breaker.canExecute("groq")).toEqual({ allowed: true, state: "CLOSED", isProbe: false });
    breaker.recordFailure("groq", err502);
    expect(breaker.getSnapshot("groq").state).toBe("CLOSED");

    breaker.recordSuccess("groq");
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(0);

    breaker.recordFailure("groq", err502);
    breaker.recordFailure("groq", err502);
    expect(breaker.getSnapshot("groq").state).toBe("OPEN");
    expect(breaker.canExecute("groq").allowed).toBe(false);

    now += 10_000;
    expect(breaker.canExecute("groq")).toEqual({ allowed: true, state: "HALF_OPEN", isProbe: true });
    expect(breaker.canExecute("groq").allowed).toBe(false);

    breaker.recordFailure("groq", err502);
    expect(breaker.getSnapshot("groq").state).toBe("OPEN");

    now += 10_000;
    expect(breaker.canExecute("groq").isProbe).toBe(true);
    breaker.recordSuccess("groq");
    expect(breaker.getSnapshot("groq").state).toBe("CLOSED");
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(0);
  });

  it("ignores permanent errors, cancellations, and chaos failures and releases HALF_OPEN probes safely", () => {
    let now = 0;
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, clock: () => now });
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "auth", "provider_auth_error", 502, false));
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "chaos", "chaos_injected_failure", 503, false));
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "cancel", "client_cancelled", 499, false));
    expect(breaker.getSnapshot("groq").state).toBe("CLOSED");

    breaker.recordFailure("groq", new ProviderAdapterError("groq", "500", "provider_upstream_error", 502, true));
    now += 5_000;
    expect(breaker.canExecute("groq").isProbe).toBe(true);
    breaker.releaseProbeWithoutResult("groq");
    expect(breaker.getSnapshot("groq").halfOpenInFlight).toBe(0);
    expect(breaker.canExecute("groq").isProbe).toBe(true);
  });
});

describe("M2 retries, fallback, chaos, and streaming resilience", () => {
  it("parses exact X-Tomato-Chaos directives and rejects invalid provider names", () => {
    expect(parseChaosHeader(undefined)).toEqual({ active: false });
    expect(parseChaosHeader("fail-provider=groq")).toEqual({ active: true, failProvider: "groq" });
    expect(parseChaosHeader("fail-provider=cloudflare-workers-ai")).toEqual({
      active: true,
      failProvider: "cloudflare-workers-ai"
    });
    expect("invalidReason" in parseChaosHeader("")).toBe(true);
    expect("invalidReason" in parseChaosHeader("fail-provider=openai")).toBe(true);
    expect("invalidReason" in parseChaosHeader("fail-provider=workers-ai")).toBe(true);
    expect("invalidReason" in parseChaosHeader("drop-packets=true")).toBe(true);
  });

  it("retries transient 429 respecting Retry-After cap and computes jittered exponential backoff", async () => {
    const sleptMs: number[] = [];
    let groqCalls = 0;
    const registry = new ProviderRegistry()
      .register(
        createGroqAdapter(
          { apiKey: "gsk_mock_123456" },
          {
            fetchImpl: async () => {
              groqCalls += 1;
              if (groqCalls === 1) {
                return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
                  status: 429,
                  headers: { "retry-after": "30" }
                });
              }
              return okJsonResponse("groq", "openai/gpt-oss-20b", "recovered");
            }
          }
        )
      )
      .register(createCloudflareWorkersAiAdapter({ accountId: "a", apiToken: "t_12345678" }));

    const { result, diagnostics } = await executeChatWithResilience({
      candidates: CANDIDATES,
      registry,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      retryPolicy: { maxAttempts: 2, maxRetryAfterMs: 5_000 },
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
      random: () => 0.5
    });

    expect(result.data.choices[0]?.message.content).toBe("recovered");
    expect(diagnostics.provider).toBe("groq");
    expect(diagnostics.retryCount).toBe(1);
    expect(diagnostics.fallbackCount).toBe(0);
    expect(sleptMs).toEqual([5_000]);

    expect(
      computeBackoffDelayMs(
        2,
        new ProviderAdapterError("groq", "5xx", "provider_upstream_error", 502, true),
        { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0.2, maxRetryAfterMs: 5000 },
        () => 0.5
      )
    ).toBe(220);
  });

  it("retries 5xx, skips permanent 401 without retrying, and falls back on timeout/network errors", async () => {
    let groqCalls = 0;
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 2 });
    const registry = new ProviderRegistry()
      .register(
        createGroqAdapter(
          { apiKey: "gsk_mock_123456" },
          {
            fetchImpl: async () => {
              groqCalls += 1;
              return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
            }
          }
        )
      )
      .register(
        createCloudflareWorkersAiAdapter(
          { accountId: "a", apiToken: "t_12345678" },
          { fetchImpl: async () => okJsonResponse("cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", "cf fallback") }
        )
      );

    const authFallback = await executeChatWithResilience({
      candidates: CANDIDATES,
      registry,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      circuitBreaker: breaker,
      retryPolicy: { maxAttempts: 3 },
      sleep: async () => {}
    });
    expect(groqCalls).toBe(1);
    expect(breaker.getSnapshot("groq").consecutiveFailures).toBe(0);
    expect(authFallback.diagnostics.provider).toBe("cloudflare-workers-ai");
    expect(authFallback.diagnostics.fallbackCount).toBe(1);

    let flakyCalls = 0;
    const flakyReg = new ProviderRegistry().register(
      createGroqAdapter(
        { apiKey: "gsk_mock_123456" },
        {
          fetchImpl: async () => {
            flakyCalls += 1;
            if (flakyCalls === 1) {
              return new Response(JSON.stringify({ error: { message: "503" } }), { status: 503 });
            }
            return okJsonResponse("groq", "openai/gpt-oss-20b", "ok-after-5xx");
          }
        }
      )
    );
    const r5xx = await executeChatWithResilience({
      candidates: [CANDIDATES[0]!],
      registry: flakyReg,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      retryPolicy: { maxAttempts: 2 },
      sleep: async () => {}
    });
    expect(r5xx.diagnostics.retryCount).toBe(1);

    const timeoutReg = new ProviderRegistry()
      .register(
        createGroqAdapter(
          { apiKey: "gsk_mock_123456", timeoutMs: 20 },
          {
            fetchImpl: async (_input, init) =>
              new Promise<Response>((_res, rej) => {
                init?.signal?.addEventListener("abort", () => rej(new Error("timeout")));
              })
          }
        )
      )
      .register(
        createCloudflareWorkersAiAdapter(
          { accountId: "a", apiToken: "t_12345678" },
          { fetchImpl: async () => okJsonResponse("cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", "timeout-fallback") }
        )
      );
    const timeoutRes = await executeChatWithResilience({
      candidates: CANDIDATES,
      registry: timeoutReg,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      retryPolicy: { maxAttempts: 1 }
    });
    expect(timeoutRes.diagnostics.provider).toBe("cloudflare-workers-ai");
    expect(timeoutRes.diagnostics.fallbackCount).toBe(1);
  });

  it("skips OPEN breaker providers, handles all-providers-unavailable, and cancels during backoff", async () => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 1 });
    breaker.recordFailure("groq", new ProviderAdapterError("groq", "500", "provider_upstream_error", 502, true));
    const groqFetch = vi.fn<typeof fetch>();
    const registry = new ProviderRegistry()
      .register(createGroqAdapter({ apiKey: "gsk_mock_123456" }, { fetchImpl: groqFetch }))
      .register(
        createCloudflareWorkersAiAdapter(
          { accountId: "a", apiToken: "t_12345678" },
          { fetchImpl: async () => okJsonResponse("cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash") }
        )
      );

    const skippedRes = await executeChatWithResilience({
      candidates: CANDIDATES,
      registry,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      circuitBreaker: breaker
    });
    expect(groqFetch).not.toHaveBeenCalled();
    expect(skippedRes.diagnostics.provider).toBe("cloudflare-workers-ai");
    expect(skippedRes.diagnostics.fallbackCount).toBe(1);

    breaker.recordFailure(
      "cloudflare-workers-ai",
      new ProviderAdapterError("cloudflare-workers-ai", "500", "provider_upstream_error", 502, true)
    );
    await expect(
      executeChatWithResilience({
        candidates: CANDIDATES,
        registry,
        request: TEST_REQ,
        context: TEST_CONTEXT,
        circuitBreaker: breaker
      })
    ).rejects.toMatchObject({ code: "all_providers_unavailable", statusCode: 503 });

    const abortCtrl = new AbortController();
    const retryReg = new ProviderRegistry().register(
      createGroqAdapter(
        { apiKey: "gsk_mock_123456" },
        { fetchImpl: async () => new Response("{}", { status: 429 }) }
      )
    );
    await expect(
      executeChatWithResilience({
        candidates: [CANDIDATES[0]!],
        registry: retryReg,
        request: TEST_REQ,
        context: { ...TEST_CONTEXT, signal: abortCtrl.signal },
        retryPolicy: { maxAttempts: 2 },
        sleep: async () => {
          abortCtrl.abort();
          throw new Error("cancelled");
        }
      })
    ).rejects.toMatchObject({ statusCode: 499, code: "client_cancelled" });
  });

  it("handles chaos injection in both directions without touching breaker or latency", async () => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 1 });
    const latency = new ProviderLatencyTracker();
    const groqFetch = vi.fn<typeof fetch>(async () => okJsonResponse("groq", "openai/gpt-oss-20b"));
    const cfFetch = vi.fn<typeof fetch>(async () => okJsonResponse("cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash"));

    const registry = new ProviderRegistry()
      .register(createGroqAdapter({ apiKey: "gsk_mock_123456" }, { fetchImpl: groqFetch }))
      .register(createCloudflareWorkersAiAdapter({ accountId: "a", apiToken: "t_12345678" }, { fetchImpl: cfFetch }));

    const r1 = await executeChatWithResilience({
      candidates: CANDIDATES,
      registry,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      chaosFailProvider: "groq",
      circuitBreaker: breaker,
      latencyTracker: latency
    });
    expect(groqFetch).not.toHaveBeenCalled();
    expect(cfFetch).toHaveBeenCalledTimes(1);
    expect(r1.diagnostics.provider).toBe("cloudflare-workers-ai");
    expect(breaker.getSnapshot("groq").state).toBe("CLOSED");
    expect(latency.getEstimate("groq")).toBeUndefined();

    const r2 = await executeChatWithResilience({
      candidates: [...CANDIDATES].reverse(),
      registry,
      request: TEST_REQ,
      context: TEST_CONTEXT,
      chaosFailProvider: "cloudflare-workers-ai",
      circuitBreaker: breaker,
      latencyTracker: latency
    });
    expect(cfFetch).toHaveBeenCalledTimes(1);
    expect(groqFetch).toHaveBeenCalledTimes(1);
    expect(r2.diagnostics.provider).toBe("groq");
    expect(breaker.getSnapshot("cloudflare-workers-ai").state).toBe("CLOSED");
  });

  it("streaming falls back pre-first-event and never switches after first event commits", async () => {
    const cfFetch = vi.fn<typeof fetch>(async () =>
      sseResponse([
        'data: {"id":"cf-1","object":"chat.completion.chunk","created":1,"model":"@cf/zai-org/glm-4.7-flash","choices":[{"index":0,"delta":{"content":"fallback-stream"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ])
    );

    const preErrReg = new ProviderRegistry()
      .register(
        createGroqAdapter(
          { apiKey: "gsk_mock_123456" },
          { fetchImpl: async () => sseResponse(['data: {"error":{"message":"boom"}}\n\n']) }
        )
      )
      .register(createCloudflareWorkersAiAdapter({ accountId: "a", apiToken: "t_12345678" }, { fetchImpl: cfFetch }));

    const preErrRes = await executeStreamWithResilience({
      candidates: CANDIDATES,
      registry: preErrReg,
      request: { ...TEST_REQ, stream: true },
      context: TEST_CONTEXT,
      retryPolicy: { maxAttempts: 1 }
    });
    expect(preErrRes.diagnostics.provider).toBe("cloudflare-workers-ai");
    expect(preErrRes.diagnostics.fallbackCount).toBe(1);

    const midStreamCfFetch = vi.fn<typeof fetch>();
    const midErrReg = new ProviderRegistry()
      .register(
        createGroqAdapter(
          { apiKey: "gsk_mock_123456" },
          {
            fetchImpl: async () =>
              sseResponse([
                'data: {"id":"g-1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"committed"},"finish_reason":null}]}\n\n',
                'data: {"error":{"message":"mid drop","code":"mid_fail"}}\n\n'
              ])
          }
        )
      )
      .register(
        createCloudflareWorkersAiAdapter(
          { accountId: "a", apiToken: "t_12345678" },
          { fetchImpl: midStreamCfFetch }
        )
      );

    const midRes = await executeStreamWithResilience({
      candidates: CANDIDATES,
      registry: midErrReg,
      request: { ...TEST_REQ, stream: true },
      context: TEST_CONTEXT,
      retryPolicy: { maxAttempts: 1 }
    });
    const reader = midRes.result.stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(midStreamCfFetch).not.toHaveBeenCalled();
    expect(text).toContain('"content":"committed"');
    expect(text).toContain('"code":"mid_fail"');
    expect(text).not.toContain("[DONE]");
  });
});
