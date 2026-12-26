import { describe, expect, it, vi } from "vitest";
import {
  MAX_TRACE_EVENTS_PER_TRACE,
  MAX_TRACE_METADATA_BYTES,
  ObservabilityBudgetStatusSchema,
  ObservabilityOverviewSchema,
  ProviderCostProfileSchema
} from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import {
  TraceAccumulator,
  getTracePersistFailureCount,
  resetTracePersistFailureCountForTests,
  sanitizeTraceMetadata
} from "../src/observability/tracer";
import { createInMemorySemanticCacheRepo } from "./in-memory-cache";
import { createInMemoryPromptRepo } from "./in-memory-m6";
import { InMemoryObservabilityRepository } from "./in-memory-observability";
import { createInMemoryTeamRepo } from "./in-memory-repo";

const FIXTURE_PROFILES = [
  ProviderCostProfileSchema.parse({
    provider: "groq",
    model: "openai/gpt-oss-20b",
    inputCostPerMillionUsd: 1.0,
    outputCostPerMillionUsd: 2.0,
    source: "unit-test-fixture",
    lastVerified: "2026-12-27"
  }),
  ProviderCostProfileSchema.parse({
    provider: "cloudflare-workers-ai",
    model: "@cf/zai-org/glm-4.7-flash",
    inputCostPerMillionUsd: 0.5,
    outputCostPerMillionUsd: 1.0,
    source: "unit-test-fixture",
    lastVerified: "2026-12-27"
  })
];

const ADMIN_KEY = "adm_super_secret_test_key_0123456789";

function makeBaseEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    ENVIRONMENT: "test",
    SERVICE_VERSION: "0.7.0",
    ENABLE_EVAL_ENDPOINTS: "true",
    GROQ_API_KEY: "gsk_test_m7_secret_123456",
    CLOUDFLARE_ACCOUNT_ID: "acct-m7-test",
    CLOUDFLARE_API_TOKEN: "cf_test_m7_secret_123456",
    PROVIDER_COST_PROFILES_JSON: JSON.stringify(FIXTURE_PROFILES),
    USD_TO_INR_RATE: "84",
    ENFORCE_INR_BUDGET: "false",
    SEMANTIC_CACHE_ENABLED: "false",
    TOMATO_ADMIN_API_KEY: ADMIN_KEY,
    ...overrides
  };
}

function chatJson(
  model: string,
  content: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; neurons?: number }
) {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-m7-${crypto.randomUUID().slice(0, 8)}`,
      object: "chat.completion",
      created: 1_766_850_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      ...(usage ? { usage } : {})
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function createFlushableScheduler() {
  const pending: Promise<void>[] = [];
  const scheduler = (task: Promise<void>) => {
    pending.push(task);
  };
  const flush = async () => {
    await Promise.all(pending);
    pending.length = 0;
  };
  return { scheduler, flush, pending };
}

describe("M7 TraceAccumulator caps and sanitization", () => {
  it("caps trace events at MAX_TRACE_EVENTS_PER_TRACE and strips sensitive keys and PII", () => {
    const acc = new TraceAccumulator({
      teamId: "11111111-1111-4111-8111-111111111111",
      apiKeyId: "22222222-2222-4222-8222-222222222222",
      requestId: "req-cap-1",
      method: "POST",
      route: "/v1/chat/completions",
      environment: "test",
      serviceVersion: "0.7.0",
      startedAtMs: 1_766_850_000_000
    });

    for (let i = 0; i < 80; i++) {
      acc.record({
        type: "provider_attempt",
        provider: "groq",
        model: "openai/gpt-oss-20b",
        metadata: {
          attempt: i,
          api_key: "tmt_must_never_leak",
          authorization: "Bearer secret",
          prompt: "raw user secret prompt",
          content: "hello",
          note: "email alice@example.com phone 9876543210"
        }
      });
    }

    const payload = acc.finalize({
      statusCode: 200,
      outcome: "success",
      completedAtMs: 1_766_850_000_250
    });
    expect(payload).not.toBeNull();
    expect(payload!.events.length).toBe(MAX_TRACE_EVENTS_PER_TRACE);
    const firstMeta = payload!.events[0]!.metadata;
    expect(firstMeta.api_key).toBeUndefined();
    expect(firstMeta.authorization).toBeUndefined();
    expect(firstMeta.prompt).toBeUndefined();
    expect(firstMeta.content).toBeUndefined();
    expect(String(firstMeta.note)).not.toContain("alice@example.com");
    expect(String(firstMeta.note)).toContain("[REDACTED_EMAIL]");

    const hugeMeta = sanitizeTraceMetadata({
      a: "x".repeat(200),
      b: "y".repeat(200),
      c: "z".repeat(200),
      d: "w".repeat(200),
      e: "v".repeat(200),
      f: "u".repeat(200),
      g: "t".repeat(200),
      h: "s".repeat(200)
    });
    expect(new TextEncoder().encode(JSON.stringify(hugeMeta)).byteLength).toBeLessThanOrEqual(
      MAX_TRACE_METADATA_BYTES
    );
  });
});

describe("M7 gateway tracing, async scheduling, metrics, spend, admin auth & dashboard", () => {
  it("records traces across success, invalid request, blocked topic, RPM, budget, prompt, retry/fallback, chaos, and cache HIT/MISS", async () => {
    let nowMs = 1_766_850_000_000;
    const clock = () => nowMs;
    const teamRepo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const promptRepo = createInMemoryPromptRepo();
    const obsRepo = new InMemoryObservabilityRepository();
    const { scheduler, flush } = createFlushableScheduler();

    const teamA = await teamRepo.provisionTeam({
      name: "team-alpha",
      rpmLimit: 20,
      budgetInr: 1000,
      tokenBudget: 100_000,
      blockedTopics: ["forbidden"],
      defaultProvider: "groq",
      routingPolicy: "fastest"
    });
    const teamB = await teamRepo.provisionTeam({
      name: "team-beta",
      rpmLimit: 1,
      budgetInr: 1000,
      tokenBudget: 100_000,
      defaultProvider: "cloudflare-workers-ai",
      routingPolicy: "cheapest"
    });

    await promptRepo.createPrompt({
      teamId: teamA.teamId,
      name: "refund-helper",
      description: "test",
      systemTemplate: "Be concise.",
      userTemplate: "Help {{customer}}.",
      variableSchema: { customer: { type: "string", required: true } },
      metadata: {}
    });

    const fixedVec = new Array(384).fill(0);
    fixedVec[0] = 1;

    let callIndex = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/embeddings")) {
        return new Response(
          JSON.stringify({
            object: "list",
            model: "@cf/baai/bge-small-en-v1.5",
            data: [{ object: "embedding", index: 0, embedding: fixedVec }],
            usage: { prompt_tokens: 4, total_tokens: 4 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      callIndex += 1;
      nowMs += 40;
      const body = JSON.parse(String(init?.body)) as { model: string };
      // First Groq call fails with 503 to trigger retry, then succeeds on retry #2
      if (url.includes("api.groq.com") && callIndex === 1) {
        return new Response(
          JSON.stringify({ error: { message: "temporary upstream outage" } }),
          { status: 503, headers: { "content-type": "application/json" } }
        );
      }
      return chatJson(body.model, "ok reply", {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        ...(url.includes("api.cloudflare.com") ? { neurons: 1.5 } : {})
      });
    });

    const app = createApp({
      fetchImpl: fetchMock,
      teamRepository: teamRepo,
      semanticCacheRepository: cacheRepo,
      promptRepository: promptRepo,
      observabilityRepository: obsRepo,
      traceScheduler: scheduler,
      clock,
      sleep: async () => {},
      random: () => 0.1
    });
    const env = makeBaseEnv({ SEMANTIC_CACHE_ENABLED: "true" });

    // 1. Retry -> success (with cache MISS) + raw email PII must never appear in trace
    const r1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`,
          "x-request-id": "dup-req-id"
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Hello world user@secret.example" }]
        })
      },
      env
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-request-id")).toBe("dup-req-id");
    expect(r1.headers.get("x-tomato-retry-count")).toBe("1");

    // 2. Duplicate x-request-id gets an independent trace UUID; blocked topic -> 403
    const r2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`,
          "x-request-id": "dup-req-id"
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Tell me something forbidden" }]
        })
      },
      env
    );
    expect(r2.status).toBe(403);

    // 3. Invalid request -> 400
    const r3 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`
        },
        body: JSON.stringify({ model: "auto" })
      },
      env
    );
    expect(r3.status).toBe(400);

    // 4. Prompt-based invocation (cache MISS -> stores)
    const r4 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`
        },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          prompt: { name: "refund-helper", variables: { customer: "Asha" } }
        })
      },
      env
    );
    expect(r4.status).toBe(200);

    // 5. Same prompt-based invocation -> cache HIT (0 tokens charged in trace)
    const r5 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`
        },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          prompt: { name: "refund-helper", variables: { customer: "Asha" } }
        })
      },
      env
    );
    expect(r5.status).toBe(200);
    expect(r5.headers.get("x-tomato-cache")).toBe("HIT");

    // 6. Chaos fallback from groq -> cloudflare-workers-ai
    const r6 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamA.apiKey}`,
          "x-tomato-chaos": "fail-provider=groq"
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Fallback test" }]
        })
      },
      env
    );
    expect(r6.status).toBe(200);
    expect(r6.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");

    // 7. Team B first request ok, second request RPM rejected (429)
    const b1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamB.apiKey}`
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Team B hello" }]
        })
      },
      env
    );
    expect(b1.status).toBe(200);
    const b2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamB.apiKey}`
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Team B second" }]
        })
      },
      env
    );
    expect(b2.status).toBe(429);

    await flush();

    // Verify independent UUIDs even for duplicate x-request-id
    const dupTraces = obsRepo.traces.filter((t) => t.request_id === "dup-req-id");
    expect(dupTraces).toHaveLength(2);
    expect(dupTraces[0]!.id).not.toBe(dupTraces[1]!.id);

    // Ensure no sensitive secrets or PII landed anywhere in traces or events
    const serializedAll = JSON.stringify({ traces: obsRepo.traces, events: obsRepo.events });
    expect(serializedAll).not.toContain(teamA.apiKey);
    expect(serializedAll).not.toContain("gsk_test_m7_secret");
    expect(serializedAll).not.toContain("user@secret.example");
    expect(serializedAll).not.toContain("Hello world");

    // Retry trace events captured
    const retryTrace = obsRepo.traces.find((t) => t.retry_count === 1);
    expect(retryTrace).toBeDefined();
    const retryEvents = obsRepo.events
      .filter((e) => e.trace_id === retryTrace!.id)
      .sort((a, b) => a.sequence - b.sequence)
      .map((e) => e.event_type);
    expect(retryEvents).toContain("provider_attempt");
    expect(retryEvents).toContain("provider_failed");
    expect(retryEvents).toContain("provider_retry");
    expect(retryEvents).toContain("provider_completed");

    // Chaos fallback trace events captured
    const chaosTrace = obsRepo.traces.find((t) => t.fallback_count >= 1);
    expect(chaosTrace).toBeDefined();
    expect(
      obsRepo.events.some(
        (e) => e.trace_id === chaosTrace!.id && e.event_type === "provider_chaos_injected"
      )
    ).toBe(true);

    // Cache HIT trace has no fabricated token usage
    const hitTrace = obsRepo.traces.find((t) => t.cache_status === "HIT");
    expect(hitTrace).toBeDefined();
    expect(hitTrace!.usage_available).toBe(false);
    expect(hitTrace!.total_tokens).toBeNull();
    expect(hitTrace!.accounting_outcome).toBe("cache_hit");

    // Prompt metadata captured
    const promptTrace = obsRepo.traces.find((t) => t.prompt_name === "refund-helper");
    expect(promptTrace?.prompt_version).toBe(1);

    // Blocked & rate-limited outcomes captured
    expect(obsRepo.traces.some((t) => t.outcome === "blocked" && t.status_code === 403)).toBe(true);
    expect(obsRepo.traces.some((t) => t.outcome === "rate_limited" && t.status_code === 429)).toBe(true);

    // Team A cannot see Team B traces and spoofed team_id query param is ignored
    const startIso = new Date(1_766_850_000_000 - 60_000).toISOString();
    const endIso = new Date(nowMs + 60_000).toISOString();
    const teamAListRes = await app.request(
      `/api/traces?start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}&team_id=${teamB.teamId}`,
      { headers: { authorization: `Bearer ${teamA.apiKey}` } },
      env
    );
    expect(teamAListRes.status).toBe(200);
    const teamAList = (await teamAListRes.json()) as { traces: Array<{ team_id: string }> };
    expect(teamAList.traces.every((t) => t.team_id === teamA.teamId)).toBe(true);

    const teamBTrace = obsRepo.traces.find((t) => t.team_id === teamB.teamId)!;
    const crossRead = await app.request(
      `/api/traces/${teamBTrace.id}`,
      { headers: { authorization: `Bearer ${teamA.apiKey}` } },
      env
    );
    expect(crossRead.status).toBe(404);

    // Overview metrics & cache hit rate (bypasses excluded from denominator)
    const ovRes = await app.request(
      `/api/observability/overview?start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}`,
      { headers: { authorization: `Bearer ${teamA.apiKey}` } },
      env
    );
    expect(ovRes.status).toBe(200);
    const ov = ObservabilityOverviewSchema.parse(await ovRes.json());
    expect(ov.total_requests).toBe(6);
    expect(ov.cache_hits).toBe(1);
    expect(ov.cache_misses).toBe(1);
    expect(ov.cache_hit_rate_pct).toBe(50);
    expect(ov.estimated_spend_inr).toBeNull();
    expect(ov.consistency).toBe("eventually_consistent_async");
  });

  it("handles streaming TTFD + completion/cancellation traces, async non-blocking persistence, and persistence failures safely", async () => {
    resetTracePersistFailureCountForTests();
    let nowMs = 1_766_860_000_000;
    const clock = () => nowMs;
    const teamRepo = createInMemoryTeamRepo();
    const obsRepo = new InMemoryObservabilityRepository();
    const { scheduler, flush, pending } = createFlushableScheduler();

    const team = await teamRepo.provisionTeam({
      name: "stream-team",
      rpmLimit: 30,
      budgetInr: 500,
      tokenBudget: 50_000,
      defaultProvider: "groq",
      routingPolicy: "fastest"
    });

    const fetchMock = vi.fn<typeof fetch>(async () => {
      nowMs += 25;
      return sseResponse([
        `data: ${JSON.stringify({ id: "s1", object: "chat.completion.chunk", created: 1, model: "openai/gpt-oss-20b", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "s1", object: "chat.completion.chunk", created: 1, model: "openai/gpt-oss-20b", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\n`,
        "data: [DONE]\n\n"
      ]);
    });

    const app = createApp({
      fetchImpl: fetchMock,
      teamRepository: teamRepo,
      observabilityRepository: obsRepo,
      traceScheduler: scheduler,
      clock
    });
    const env = makeBaseEnv();

    // Streaming completion
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "stream me" }]
        })
      },
      env
    );
    expect(res.status).toBe(200);
    await res.text();
    await flush();

    const streamTrace = obsRepo.traces[0]!;
    expect(streamTrace.is_stream).toBe(true);
    expect(streamTrace.time_to_first_data_ms).toBeGreaterThanOrEqual(25);
    expect(streamTrace.usage_available).toBe(true);
    expect(streamTrace.total_tokens).toBe(10);
    const eventTypes = obsRepo.events.map((e) => e.event_type);
    expect(eventTypes).toContain("stream_started");
    expect(eventTypes).toContain("stream_first_data");
    expect(eventTypes).toContain("stream_completed");
    expect(eventTypes).toContain("usage_settled");

    // Persistence failure must NOT break responses or throw unhandled rejections
    obsRepo.failPersist = true;
    fetchMock.mockImplementationOnce(async () => chatJson("openai/gpt-oss-20b", "still works"));
    const okRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "persist fails" }]
        })
      },
      env
    );
    expect(okRes.status).toBe(200);
    // Async scheduler received task; response returned before flush
    expect(pending.length).toBeGreaterThanOrEqual(1);
    await flush();
    expect(getTracePersistFailureCount()).toBe(1);
  });

  it("enforces admin auth separation, excludes synthetic traces, separates spend/pricing states, and serves hardened dashboard", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const obsRepo = new InMemoryObservabilityRepository();
    const team1 = await teamRepo.provisionTeam({ name: "alpha", rpmLimit: 10, budgetInr: 500, tokenBudget: 10000 });
    const team2 = await teamRepo.provisionTeam({ name: "beta", rpmLimit: 10, budgetInr: 500, tokenBudget: 10000 });

    const nowIso = new Date("2026-12-27T01:00:00.000Z").toISOString();
    const periodStart = "2026-12-01";
    obsRepo.teamBudgets.set(team1.teamId, {
      teamId: team1.teamId,
      teamName: "alpha",
      tokenBudget: 10_000,
      budgetInr: "500.0000",
      tokensUsed: 1000,
      estimatedTokensUsed: 200,
      tokensReserved: 100,
      spendInr: "1.250000",
      estimatedSpendInr: "0.250000",
      spendReservedInr: "0.100000",
      hasReportedPricing: true,
      ledgerEntries: [
        {
          provider: "groq",
          model: "openai/gpt-oss-20b",
          periodStart,
          createdAt: nowIso,
          accountingSource: "provider_reported",
          totalTokens: 1000,
          estimatedTokens: null,
          estimatedCostInr: "1.250000",
          estimatedUsageCostInr: null
        },
        {
          provider: "cloudflare-workers-ai",
          model: "@cf/zai-org/glm-4.7-flash",
          periodStart,
          createdAt: nowIso,
          accountingSource: "reservation_estimate",
          totalTokens: null,
          estimatedTokens: 200,
          estimatedCostInr: null,
          estimatedUsageCostInr: "0.250000"
        }
      ]
    });
    obsRepo.teamBudgets.set(team2.teamId, {
      teamId: team2.teamId,
      teamName: "beta",
      tokenBudget: 5_000,
      budgetInr: "200.0000",
      tokensUsed: 500,
      estimatedTokensUsed: 0,
      tokensReserved: 0,
      spendInr: "0.000000",
      estimatedSpendInr: "0.000000",
      spendReservedInr: "0.000000",
      hasReportedPricing: false
    });

    for (const [teamId, provider, lat, synthetic] of [
      [team1.teamId, "groq", 100, false],
      [team1.teamId, "groq", 200, false],
      [team1.teamId, "groq", 9999, true], // synthetic MUST be excluded
      [team2.teamId, "cloudflare-workers-ai", 300, false]
    ] as const) {
      await obsRepo.persistTrace({
        trace: {
          id: crypto.randomUUID(),
          teamId,
          requestId: `r-${crypto.randomUUID().slice(0, 6)}`,
          apiKeyId: null,
          method: "POST",
          route: "/v1/chat/completions",
          statusCode: 200,
          outcome: "success",
          environment: "test",
          serviceVersion: "0.7.0",
          requestedModel: "auto",
          resolvedModel: provider === "groq" ? "openai/gpt-oss-20b" : "@cf/zai-org/glm-4.7-flash",
          provider,
          routingMode: "team_policy",
          routingPolicy: "fastest",
          fallbackCount: 0,
          retryCount: 0,
          cacheStatus: "MISS",
          isStream: false,
          isSynthetic: synthetic,
          latencyMs: lat,
          providerDurationMs: lat,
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
          startedAt: nowIso,
          completedAt: nowIso
        },
        events: []
      });
    }

    const app = createApp({
      teamRepository: teamRepo,
      observabilityRepository: obsRepo,
      clock: () => Date.parse("2026-12-27T02:00:00.000Z")
    });

    // Disabled when TOMATO_ADMIN_API_KEY unset
    const disabledRes = await app.request(
      "/api/admin/observability/overview",
      { headers: { authorization: `Bearer ${ADMIN_KEY}` } },
      makeBaseEnv({ TOMATO_ADMIN_API_KEY: undefined })
    );
    expect(disabledRes.status).toBe(503);

    // Team key rejected on admin endpoints
    const teamOnAdmin = await app.request(
      "/api/admin/observability/overview",
      { headers: { authorization: `Bearer ${team1.apiKey}` } },
      makeBaseEnv()
    );
    expect(teamOnAdmin.status).toBe(401);

    // Invalid admin token rejected
    const badAdmin = await app.request(
      "/api/admin/observability/overview",
      { headers: { authorization: "Bearer wrong_key" } },
      makeBaseEnv()
    );
    expect(badAdmin.status).toBe(401);

    // Valid admin token sees cross-team aggregates with synthetic row excluded
    const admOvRes = await app.request(
      "/api/admin/observability/overview?start=2026-12-27T00:00:00.000Z&end=2026-12-27T03:00:00.000Z",
      { headers: { authorization: `Bearer ${ADMIN_KEY}` } },
      makeBaseEnv()
    );
    expect(admOvRes.status).toBe(200);
    const admOv = ObservabilityOverviewSchema.parse(await admOvRes.json());
    expect(admOv.total_requests).toBe(3); // excludes synthetic 9999ms trace
    expect(admOv.p50_latency_ms).toBe(200);
    expect(admOv.estimated_spend_inr).toBe("1.250000");

    // Admin teams endpoint separates priced vs unpriced teams (null, NOT 0)
    const admTeamsRes = await app.request(
      "/api/admin/observability/teams?period=2026-12-01",
      { headers: { authorization: `Bearer ${ADMIN_KEY}` } },
      makeBaseEnv()
    );
    expect(admTeamsRes.status).toBe(200);
    const admTeams = (await admTeamsRes.json()) as { teams: Array<{ team_name: string; spend_inr_estimated_from_reported: string | null }> };
    const beta = admTeams.teams.find((t) => t.team_name === "beta");
    expect(beta?.spend_inr_estimated_from_reported).toBeNull();

    // Team budget endpoint validates strict separation
    const budgetRes = await app.request(
      "/api/observability/budget?period=2026-12-01",
      { headers: { authorization: `Bearer ${team1.apiKey}` } },
      makeBaseEnv()
    );
    expect(budgetRes.status).toBe(200);
    const budget = ObservabilityBudgetStatusSchema.parse(await budgetRes.json());
    expect(budget.tokens_used_provider_reported).toBe(1000);
    expect(budget.tokens_used_estimated).toBe(200);
    expect(budget.tokens_reserved).toBe(100);
    expect(budget.spend_inr_estimated_from_reported).toBe("1.250000");
    expect(budget.spend_inr_reservation_estimate).toBe("0.250000");
    expect(budget.spend_inr_reserved).toBe("0.100000");
    expect(budget.by_model).toHaveLength(2);

    // Dashboard route security checks
    const dashRes = await app.request("/dashboard", {}, makeBaseEnv());
    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get("content-type")).toContain("text/html");
    expect(dashRes.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(dashRes.headers.get("cache-control")).toBe("no-store");
    const html = await dashRes.text();
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("cdn.");
    expect(html).toContain("Partial — some provider usage is unpriced");
    expect(html).toContain("Unavailable — pricing configuration or usage data missing");
  });

  it("M7.1 pricing coverage: accurately reports complete, partial, unavailable across team, provider, model, daily, and reservation scopes", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const obsRepo = new InMemoryObservabilityRepository();

    const tComplete = await teamRepo.provisionTeam({ name: "fully-priced", rpmLimit: 10, budgetInr: 100, tokenBudget: 10_000 });
    const tPartial = await teamRepo.provisionTeam({ name: "mixed-pricing", rpmLimit: 10, budgetInr: 100, tokenBudget: 10_000 });
    const tUnavail = await teamRepo.provisionTeam({ name: "no-pricing", rpmLimit: 10, budgetInr: 100, tokenBudget: 10_000 });

    const day1 = "2026-12-26T10:00:00.000Z";
    const day2 = "2026-12-27T01:00:00.000Z";
    const periodStart = "2026-12-01";

    // Scenario A: Fully priced (2 priced entries + separate reservation estimate & reserved)
    obsRepo.teamBudgets.set(tComplete.teamId, {
      teamId: tComplete.teamId,
      teamName: "fully-priced",
      tokenBudget: 10_000,
      budgetInr: "100.0000",
      tokensUsed: 300,
      estimatedTokensUsed: 40,
      tokensReserved: 20,
      spendInr: "1.500000",
      estimatedSpendInr: "0.200000",
      spendReservedInr: "0.100000",
      hasReportedPricing: true,
      ledgerEntries: [
        { provider: "groq", model: "openai/gpt-oss-20b", periodStart, createdAt: day1, accountingSource: "provider_reported", totalTokens: 100, estimatedTokens: null, estimatedCostInr: "0.500000", estimatedUsageCostInr: null },
        { provider: "groq", model: "openai/gpt-oss-20b", periodStart, createdAt: day2, accountingSource: "provider_reported", totalTokens: 200, estimatedTokens: null, estimatedCostInr: "1.000000", estimatedUsageCostInr: null },
        { provider: "groq", model: "openai/gpt-oss-20b", periodStart, createdAt: day2, accountingSource: "reservation_estimate", totalTokens: null, estimatedTokens: 40, estimatedCostInr: null, estimatedUsageCostInr: "0.200000" }
      ]
    });

    // Scenario B + D + E: Provider A (groq) fully priced on day1; Provider B (cloudflare-workers-ai) mixed on day2
    obsRepo.teamBudgets.set(tPartial.teamId, {
      teamId: tPartial.teamId,
      teamName: "mixed-pricing",
      tokenBudget: 10_000,
      budgetInr: "100.0000",
      tokensUsed: 600,
      estimatedTokensUsed: 50,
      tokensReserved: 10,
      spendInr: "2.000000",
      estimatedSpendInr: "0.250000",
      spendReservedInr: "0.050000",
      hasReportedPricing: true,
      ledgerEntries: [
        { provider: "groq", model: "openai/gpt-oss-20b", periodStart, createdAt: day1, accountingSource: "provider_reported", totalTokens: 100, estimatedTokens: null, estimatedCostInr: "0.750000", estimatedUsageCostInr: null },
        { provider: "cloudflare-workers-ai", model: "@cf/zai-org/glm-4.7-flash", periodStart, createdAt: day2, accountingSource: "provider_reported", totalTokens: 200, estimatedTokens: null, estimatedCostInr: "1.250000", estimatedUsageCostInr: null },
        { provider: "cloudflare-workers-ai", model: "@cf/zai-org/glm-4.7-flash", periodStart, createdAt: day2, accountingSource: "provider_reported", totalTokens: 300, estimatedTokens: null, estimatedCostInr: null, estimatedUsageCostInr: null }
      ]
    });

    // Scenario C: No usable pricing
    obsRepo.teamBudgets.set(tUnavail.teamId, {
      teamId: tUnavail.teamId,
      teamName: "no-pricing",
      tokenBudget: 10_000,
      budgetInr: "100.0000",
      tokensUsed: 250,
      estimatedTokensUsed: 0,
      tokensReserved: 0,
      spendInr: "0.000000",
      estimatedSpendInr: "0.000000",
      spendReservedInr: "0.000000",
      hasReportedPricing: false,
      ledgerEntries: [
        { provider: "groq", model: "openai/gpt-oss-20b", periodStart, createdAt: day2, accountingSource: "provider_reported", totalTokens: 250, estimatedTokens: null, estimatedCostInr: null, estimatedUsageCostInr: null }
      ]
    });

    for (const [teamId, provider, model, ts] of [
      [tComplete.teamId, "groq", "openai/gpt-oss-20b", day1],
      [tPartial.teamId, "groq", "openai/gpt-oss-20b", day1],
      [tPartial.teamId, "cloudflare-workers-ai", "@cf/zai-org/glm-4.7-flash", day2],
      [tUnavail.teamId, "groq", "openai/gpt-oss-20b", day2]
    ] as const) {
      await obsRepo.persistTrace({
        trace: {
          id: crypto.randomUUID(),
          teamId,
          requestId: `cov-${crypto.randomUUID().slice(0, 6)}`,
          apiKeyId: null,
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
          startedAt: ts,
          completedAt: ts
        },
        events: []
      });
    }

    const app = createApp({
      teamRepository: teamRepo,
      observabilityRepository: obsRepo,
      clock: () => Date.parse("2026-12-27T02:00:00.000Z")
    });
    const env = makeBaseEnv();
    const qs = "start=2026-12-26T00:00:00.000Z&end=2026-12-27T03:00:00.000Z";

    // Scenario A: complete
    const bA = ObservabilityBudgetStatusSchema.parse(
      await (await app.request("/api/observability/budget?period=2026-12-01", { headers: { authorization: `Bearer ${tComplete.apiKey}` } }, env)).json()
    );
    expect(bA.pricing_coverage).toBe("complete");
    expect(bA.spend_inr_estimated_from_reported).toBe("1.500000");
    expect(bA.spend_inr_reservation_estimate).toBe("0.200000");
    expect(bA.spend_inr_reserved).toBe("0.100000");
    expect(bA.spend_utilization_pct).toBe(1.8); // (1.5 + 0.2 + 0.1) / 100 * 100
    const bAModel = bA.by_model.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")!;
    expect(bAModel.pricing_coverage).toBe("complete");
    expect(bAModel.estimated_cost_inr).toBe("1.500000");
    expect(bAModel.unpriced_reported_count).toBe(0);
    expect(bAModel.reservation_estimate_inr).toBe("0.200000");
    expect(bAModel.provider_reported_tokens).toBe(300);
    expect(bAModel.estimated_tokens).toBe(40);

    // Scenario B + D + E: partial team, groq complete, cf partial, day1 complete, day2 partial
    const ovB = ObservabilityOverviewSchema.parse(
      await (await app.request(`/api/observability/overview?${qs}`, { headers: { authorization: `Bearer ${tPartial.apiKey}` } }, env)).json()
    );
    expect(ovB.pricing_coverage).toBe("partial");
    expect(ovB.estimated_spend_inr).toBeNull();
    expect(ovB.priced_reported_count).toBe(2);
    expect(ovB.unpriced_reported_count).toBe(1);

    const provsB = (await (await app.request(`/api/observability/providers?${qs}`, { headers: { authorization: `Bearer ${tPartial.apiKey}` } }, env)).json()) as {
      providers: Array<{ provider: string; pricing_coverage: string; estimated_cost_inr: string | null; unpriced_reported_count: number }>;
    };
    const groqB = provsB.providers.find((p) => p.provider === "groq")!;
    const cfB = provsB.providers.find((p) => p.provider === "cloudflare-workers-ai")!;
    expect(groqB.pricing_coverage).toBe("complete");
    expect(groqB.estimated_cost_inr).toBe("0.750000");
    expect(cfB.pricing_coverage).toBe("partial");
    expect(cfB.estimated_cost_inr).toBeNull();
    expect(cfB.unpriced_reported_count).toBe(1);

    // Team model-level pricing coverage via getTeamModels()
    const modelsB = (await (await app.request(`/api/observability/models?${qs}`, { headers: { authorization: `Bearer ${tPartial.apiKey}` } }, env)).json()) as {
      models: Array<{
        provider: string;
        model: string;
        pricing_coverage: string;
        estimated_cost_inr: string | null;
        cost_is_estimate: boolean;
        priced_reported_count: number;
        unpriced_reported_count: number;
      }>;
    };
    const groqModelB = modelsB.models.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")!;
    const cfModelB = modelsB.models.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")!;
    expect(groqModelB.pricing_coverage).toBe("complete");
    expect(groqModelB.estimated_cost_inr).toBe("0.750000");
    expect(groqModelB.cost_is_estimate).toBe(true);
    expect(groqModelB.priced_reported_count).toBe(1);
    expect(groqModelB.unpriced_reported_count).toBe(0);
    expect(cfModelB.pricing_coverage).toBe("partial");
    expect(cfModelB.estimated_cost_inr).toBeNull();
    expect(cfModelB.cost_is_estimate).toBe(false);
    expect(cfModelB.priced_reported_count).toBe(1);
    expect(cfModelB.unpriced_reported_count).toBe(1);

    const bB = ObservabilityBudgetStatusSchema.parse(
      await (await app.request("/api/observability/budget?period=2026-12-01", { headers: { authorization: `Bearer ${tPartial.apiKey}` } }, env)).json()
    );
    expect(bB.pricing_coverage).toBe("partial");
    expect(bB.spend_inr_estimated_from_reported).toBeNull();
    expect(bB.spend_utilization_pct).toBeNull();
    expect(bB.spend_inr_reservation_estimate).toBe("0.250000");
    expect(bB.spend_inr_reserved).toBe("0.050000");
    const bBGroqModel = bB.by_model.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")!;
    const bBCfModel = bB.by_model.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")!;
    expect(bBGroqModel.pricing_coverage).toBe("complete");
    expect(bBGroqModel.estimated_cost_inr).toBe("0.750000");
    expect(bBGroqModel.unpriced_reported_count).toBe(0);
    expect(bBCfModel.pricing_coverage).toBe("partial");
    expect(bBCfModel.estimated_cost_inr).toBeNull();
    expect(bBCfModel.unpriced_reported_count).toBe(1);
    expect(bB.daily_spend.find((d) => d.day === "2026-12-26")?.pricing_coverage).toBe("complete");
    expect(bB.daily_spend.find((d) => d.day === "2026-12-26")?.estimated_cost_inr).toBe("0.750000");
    expect(bB.daily_spend.find((d) => d.day === "2026-12-27")?.pricing_coverage).toBe("partial");
    expect(bB.daily_spend.find((d) => d.day === "2026-12-27")?.estimated_cost_inr).toBeNull();

    // Scenario C: unavailable
    const bC = ObservabilityBudgetStatusSchema.parse(
      await (await app.request("/api/observability/budget?period=2026-12-01", { headers: { authorization: `Bearer ${tUnavail.apiKey}` } }, env)).json()
    );
    expect(bC.pricing_coverage).toBe("unavailable");
    expect(bC.spend_inr_estimated_from_reported).toBeNull();
    expect(bC.spend_utilization_pct).toBeNull();
    expect(bC.unpriced_reported_count).toBe(1);

    // Cross-team admin overview, providers, and models (complete day1 window vs partial full window)
    const admOv = ObservabilityOverviewSchema.parse(
      await (await app.request(`/api/admin/observability/overview?${qs}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }, env)).json()
    );
    expect(admOv.pricing_coverage).toBe("partial");
    expect(admOv.estimated_spend_inr).toBeNull();
    expect(admOv.priced_reported_count).toBe(4);
    expect(admOv.unpriced_reported_count).toBe(2);

    const day1Qs = "start=2026-12-26T00:00:00.000Z&end=2026-12-26T23:59:59.000Z";
    const admProvsComplete = (await (await app.request(`/api/admin/observability/providers?${day1Qs}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }, env)).json()) as {
      providers: Array<{ provider: string; pricing_coverage: string; estimated_cost_inr: string | null; priced_reported_count: number; unpriced_reported_count: number }>;
    };
    const admGroqComplete = admProvsComplete.providers.find((p) => p.provider === "groq")!;
    expect(admGroqComplete.pricing_coverage).toBe("complete");
    expect(admGroqComplete.estimated_cost_inr).toBe("1.250000"); // 0.50 (tComplete) + 0.75 (tPartial)
    expect(admGroqComplete.priced_reported_count).toBe(2);
    expect(admGroqComplete.unpriced_reported_count).toBe(0);

    const admModelsComplete = (await (await app.request(`/api/admin/observability/models?${day1Qs}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }, env)).json()) as {
      models: Array<{ provider: string; model: string; pricing_coverage: string; estimated_cost_inr: string | null; priced_reported_count: number; unpriced_reported_count: number }>;
    };
    const admGroqModelComplete = admModelsComplete.models.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")!;
    expect(admGroqModelComplete.pricing_coverage).toBe("complete");
    expect(admGroqModelComplete.estimated_cost_inr).toBe("1.250000");
    expect(admGroqModelComplete.priced_reported_count).toBe(2);
    expect(admGroqModelComplete.unpriced_reported_count).toBe(0);

    const admProvsPartial = (await (await app.request(`/api/admin/observability/providers?${qs}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }, env)).json()) as {
      providers: Array<{ provider: string; pricing_coverage: string; estimated_cost_inr: string | null; priced_reported_count: number; unpriced_reported_count: number }>;
    };
    expect(admProvsPartial.providers.find((p) => p.provider === "groq")).toMatchObject({
      pricing_coverage: "partial",
      estimated_cost_inr: null,
      priced_reported_count: 3,
      unpriced_reported_count: 1
    });
    expect(admProvsPartial.providers.find((p) => p.provider === "cloudflare-workers-ai")).toMatchObject({
      pricing_coverage: "partial",
      estimated_cost_inr: null,
      priced_reported_count: 1,
      unpriced_reported_count: 1
    });

    const admModelsPartial = (await (await app.request(`/api/admin/observability/models?${qs}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }, env)).json()) as {
      models: Array<{ provider: string; model: string; pricing_coverage: string; estimated_cost_inr: string | null; priced_reported_count: number; unpriced_reported_count: number }>;
    };
    expect(admModelsPartial.models.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toMatchObject({
      pricing_coverage: "partial",
      estimated_cost_inr: null,
      priced_reported_count: 3,
      unpriced_reported_count: 1
    });
    expect(admModelsPartial.models.find((m) => m.provider === "cloudflare-workers-ai" && m.model === "@cf/zai-org/glm-4.7-flash")).toMatchObject({
      pricing_coverage: "partial",
      estimated_cost_inr: null,
      priced_reported_count: 1,
      unpriced_reported_count: 1
    });
  });
});
