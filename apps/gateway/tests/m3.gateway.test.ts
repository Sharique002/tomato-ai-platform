import { describe, expect, it, vi } from "vitest";
import { OpenAiErrorEnvelopeSchema } from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import { createInMemoryTeamRepo } from "./in-memory-repo";

// Explicitly synthetic unit-test fixture rates (NOT real vendor prices).
const FIXTURE_COST_PROFILES = [
  {
    provider: "groq" as const,
    model: "openai/gpt-oss-20b",
    inputCostPerMillionUsd: 1.0,
    outputCostPerMillionUsd: 2.0,
    source: "unit-test-fixture",
    lastVerified: "2026-12-26"
  },
  {
    provider: "cloudflare-workers-ai" as const,
    model: "@cf/zai-org/glm-4.7-flash",
    inputCostPerMillionUsd: 0.5,
    outputCostPerMillionUsd: 1.0,
    source: "unit-test-fixture",
    lastVerified: "2026-12-26"
  }
];

const BASE_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_m3_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m3-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m3_token_123456",
  PROVIDER_COST_PROFILES_JSON: JSON.stringify(FIXTURE_COST_PROFILES),
  USD_TO_INR_RATE: "84",
  ENFORCE_INR_BUDGET: "true"
};

function okJson(
  model: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; neurons?: number }
) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-m3",
      object: "chat.completion",
      created: 1_766_755_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      ...(usage ? { usage } : {})
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function sseResponse(chunks: string[], headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream", ...headers } }
  );
}

describe("Gateway M3: per-key RPM, token budgets, INR accounting, and streaming usage", () => {
  it("enforces per-key RPM with headers, window reset, key isolation, and never calls provider when limited", async () => {
    let now = 1_766_755_200_000; // aligned to minute boundary
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ rpmLimit: 2, keyRpmLimit: 2 });
    const key2 = await repo.addApiKeyForTeam(team.teamId, 1);
    const otherTeam = await repo.provisionTeam({ rpmLimit: 1, keyRpmLimit: 1 });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      okJson("openai/gpt-oss-20b", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
    );

    const app = createApp({ teamRepository: repo, fetchImpl: fetchMock, clock: () => now });
    const send = (key: string) =>
      app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", max_completion_tokens: 10, messages: [{ role: "user", content: "hi" }] })
        },
        BASE_ENV
      );

    const r1 = await send(team.apiKey);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-ratelimit-limit")).toBe("2");
    expect(r1.headers.get("x-ratelimit-remaining")).toBe("1");
    expect(r1.headers.get("x-ratelimit-reset")).toBeTruthy();

    const r2 = await send(team.apiKey);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-ratelimit-remaining")).toBe("0");

    // 3rd request blocked before calling upstream
    const callsBeforeLimit = fetchMock.mock.calls.length;
    const r3 = await send(team.apiKey);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBeTruthy();
    expect(r3.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(OpenAiErrorEnvelopeSchema.parse(await r3.json()).error.code).toBe("rate_limit_exceeded");
    expect(fetchMock.mock.calls.length).toBe(callsBeforeLimit);

    // Different key of the SAME team has its own independent RPM limit (1)
    expect((await send(key2.apiKey)).status).toBe(200);
    expect((await send(key2.apiKey)).status).toBe(429);

    // Different team is independent
    expect((await send(otherTeam.apiKey)).status).toBe(200);

    // Next UTC minute resets window
    now += 60_000;
    const resetRes = await send(team.apiKey);
    expect(resetRes.status).toBe(200);
    expect(resetRes.headers.get("x-ratelimit-remaining")).toBe("1");
  });

  it("accounts exact input/output/total tokens, reconciles INR cost, and enforces token/INR budgets", async () => {
    const repo = createInMemoryTeamRepo();
    const tokenTeam = await repo.provisionTeam({ tokenBudget: 50, budgetInr: 100 });
    const app = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        okJson("openai/gpt-oss-20b", { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 })
    });

    const first = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenTeam.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 25,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      BASE_ENV
    );
    expect(first.status).toBe(200);

    const period = await repo.getUsagePeriod(tokenTeam.teamId);
    expect(period?.tokensUsed).toBe(30);
    expect(period?.tokensReserved).toBe(0);
    // (10 * 1.0 + 20 * 2.0) / 1_000_000 * 84 = 0.004200 INR
    expect(period?.spendInr).toBe("0.004200");
    expect(period?.spendReservedInr).toBe("0.000000");

    const ledger = await repo.listUsageLedger(tokenTeam.teamId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.status).toBe("completed");
    expect(ledger[0]?.inputTokens).toBe(10);
    expect(ledger[0]?.outputTokens).toBe(20);
    expect(ledger[0]?.totalTokens).toBe(30);
    expect(ledger[0]?.estimatedCostInr).toBe("0.004200");
    expect(ledger[0]?.costIsEstimate).toBe(true);
    expect(ledger[0]?.pricingSource).toBe("unit-test-fixture");
    expect(ledger[0]?.exchangeRateUsdToInr).toBe("84.0000");

    // Second request wants to reserve > remaining 20 tokens -> 429 team_token_budget_exceeded
    const blockedTok = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenTeam.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 25,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      BASE_ENV
    );
    expect(blockedTok.status).toBe(429);
    expect(OpenAiErrorEnvelopeSchema.parse(await blockedTok.json()).error.code).toBe(
      "team_token_budget_exceeded"
    );

    // INR budget exhaustion test
    const inrTeam = await repo.provisionTeam({ tokenBudget: 1_000_000, budgetInr: 0.001 });
    const blockedInr = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${inrTeam.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 100, // reserve = (2*1 + 100*2)/1e6 * 84 = 0.016968 > 0.001
          messages: [{ role: "user", content: "hello" }]
        })
      },
      BASE_ENV
    );
    expect(blockedInr.status).toBe(429);
    expect(OpenAiErrorEnvelopeSchema.parse(await blockedInr.json()).error.code).toBe(
      "team_spend_budget_exceeded"
    );
  });

  it("rejects missing or invalid pricing config when INR enforcement requires it", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam();
    const fetchMock = vi.fn<typeof fetch>();
    const app = createApp({ teamRepository: repo, fetchImpl: fetchMock });

    const missingPricing = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      { ...BASE_ENV, PROVIDER_COST_PROFILES_JSON: undefined }
    );
    expect(missingPricing.status).toBe(503);
    expect(OpenAiErrorEnvelopeSchema.parse(await missingPricing.json()).error.code).toBe(
      "pricing_not_configured"
    );

    const invalidPricing = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "hi" }] })
      },
      { ...BASE_ENV, PROVIDER_COST_PROFILES_JSON: "{invalid-json" }
    );
    expect(invalidPricing.status).toBe(503);
    expect(OpenAiErrorEnvelopeSchema.parse(await invalidPricing.json()).error.code).toBe(
      "pricing_config_invalid"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("releases reservations on provider failure, handles retry/fallback without double-counting, and separates Neurons", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ tokenBudget: 500, budgetInr: 10, routingPolicy: "best_quality" });
    let groqCalls = 0;

    const app = createApp({
      teamRepository: repo,
      retryPolicy: { maxAttempts: 2 },
      sleep: async () => {},
      fetchImpl: async (input) => {
        if (String(input).includes("api.groq.com")) {
          groqCalls += 1;
          return new Response(JSON.stringify({ error: { message: "503" } }), { status: 503 });
        }
        return okJson("@cf/zai-org/glm-4.7-flash", {
          prompt_tokens: 10,
          completion_tokens: 10,
          total_tokens: 20,
          neurons: 3.5
        });
      }
    });

    // Groq fails twice -> fallback to CF succeeds -> strictly ONE ledger row, CF cost & Neurons kept separate!
    const fallbackRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "auto", max_completion_tokens: 50, messages: [{ role: "user", content: "hi" }] })
      },
      BASE_ENV
    );
    expect(fallbackRes.status).toBe(200);
    expect(groqCalls).toBe(2);
    expect(fallbackRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(fallbackRes.headers.get("x-tomato-retry-count")).toBe("1");
    expect(fallbackRes.headers.get("x-tomato-fallback-count")).toBe("1");
    const json = (await fallbackRes.json()) as { usage: Record<string, unknown> };
    expect(json.usage).not.toHaveProperty("neurons");

    const ledger = await repo.listUsageLedger(team.teamId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.provider).toBe("cloudflare-workers-ai");
    expect(ledger[0]?.totalTokens).toBe(20);
    expect(ledger[0]?.providerMetering?.neurons).toBe(3.5);
    // CF cost = (10*0.5 + 10*1.0)/1e6 * 84 = 0.001260 INR (NOT Groq's rate!)
    expect(ledger[0]?.estimatedCostInr).toBe("0.001260");

    // Failed upstream releases reservation completely
    const failApp = createApp({
      teamRepository: repo,
      retryPolicy: { maxAttempts: 1 },
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 })
    });
    const failRes = await failApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({ model: "groq/openai/gpt-oss-20b", max_completion_tokens: 50, messages: [{ role: "user", content: "hi" }] })
      },
      BASE_ENV
    );
    expect(failRes.status).toBe(502);
    const periodAfterFail = await repo.getUsagePeriod(team.teamId);
    expect(periodAfterFail?.tokensUsed).toBe(20);
    expect(periodAfterFail?.tokensReserved).toBe(0);
    expect(periodAfterFail?.spendReservedInr).toBe("0.000000");
  });

  it("captures streaming usage without altering SSE chunks, marks absent usage honestly, and handles cancel", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ tokenBudget: 500, budgetInr: 10 });

    const withUsageApp = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        sseResponse(
          [
            'data: {"id":"su-1","object":"chat.completion.chunk","created":1,"model":"@cf/zai-org/glm-4.7-flash","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
            'data: {"id":"su-1","object":"chat.completion.chunk","created":1,"model":"@cf/zai-org/glm-4.7-flash","choices":[],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12,"neurons":1.75}}\n\n',
            "data: [DONE]\n\n"
          ],
          { "cf-ai-neurons": "1.75" }
        )
    });
    const s1 = await withUsageApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "@cf/zai-org/glm-4.7-flash",
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: 20,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_ENV
    );
    const s1Text = await s1.text();
    expect(s1Text).toContain('"content":"hi"');
    expect(s1Text).toContain('"total_tokens":12');

    // Absent usage in stream -> completed_usage_unavailable (NULL tokens/cost, NOT fabricated 0!)
    const noUsageApp = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        sseResponse([
          'data: {"id":"su-2","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"bye"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n"
        ])
    });
    const s2 = await noUsageApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          stream: true,
          max_completion_tokens: 20,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_ENV
    );
    await s2.text();

    // Cancelled stream releases reservation
    const cancelApp = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"id":"su-3","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
              );
            }
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
    });
    const s3 = await cancelApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          stream: true,
          max_completion_tokens: 20,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_ENV
    );
    const reader = s3.body!.getReader();
    await reader.read();
    await reader.cancel();

    const rows = await repo.listUsageLedger(team.teamId);
    const rWithUsage = rows.find((r) => r.status === "completed");
    const rNoUsage = rows.find((r) => r.status === "completed_usage_unavailable");
    const rCancelled = rows.find((r) => r.status === "cancelled");

    expect(rWithUsage?.totalTokens).toBe(12);
    expect(rWithUsage?.usageAvailable).toBe(true);
    expect(rWithUsage?.providerMetering?.neurons).toBe(1.75);

    expect(rNoUsage?.usageAvailable).toBe(false);
    expect(rNoUsage?.inputTokens).toBeNull();
    expect(rNoUsage?.outputTokens).toBeNull();
    expect(rNoUsage?.totalTokens).toBeNull();
    expect(rNoUsage?.estimatedCostInr).toBeNull();
    expect(rNoUsage?.accountingSource).toBe("reservation_estimate");
    expect(rNoUsage?.estimatedTokens).toBe(rNoUsage?.reservedTokens);
    expect(rNoUsage?.estimatedTokens).toBeGreaterThan(0);
    expect(rNoUsage?.estimatedUsageCostInr).toBe(rNoUsage?.reservedCostInr);
    expect(Number(rNoUsage?.estimatedUsageCostInr)).toBeGreaterThan(0);

    expect(rCancelled?.errorCode).toBe("client_cancelled");
    expect(rCancelled?.accountingSource).toBe("released");
    expect(rCancelled?.estimatedTokens).toBeNull();

    const period = await repo.getUsagePeriod(team.teamId);
    expect(period?.tokensUsed).toBe(12);
    expect(period?.estimatedTokensUsed).toBe(rNoUsage?.reservedTokens);
    expect(Number(period?.estimatedSpendInr)).toBeCloseTo(
      Number(rNoUsage?.reservedCostInr),
      6
    );
    expect(period?.tokensReserved).toBe(0);
    expect(period?.spendReservedInr).toBe("0.000000");
  });

  it("Finding 1: non-streaming and streaming unavailable usage count estimated tokens/INR against budget and reconcile overages", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ tokenBudget: 50, budgetInr: 10 });

    // Non-streaming response omitting `usage`
    const noUsageApp = createApp({
      teamRepository: repo,
      fetchImpl: async () => okJson("openai/gpt-oss-20b")
    });
    const res1 = await noUsageApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 20,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      BASE_ENV
    );
    expect(res1.status).toBe(200);
    const ledger1 = (await repo.listUsageLedger(team.teamId))[0]!;
    expect(ledger1.status).toBe("completed_usage_unavailable");
    expect(ledger1.usageAvailable).toBe(false);
    expect(ledger1.inputTokens).toBeNull();
    expect(ledger1.outputTokens).toBeNull();
    expect(ledger1.totalTokens).toBeNull();
    expect(ledger1.estimatedCostInr).toBeNull();
    expect(ledger1.accountingSource).toBe("reservation_estimate");
    expect(ledger1.estimatedTokens).toBe(ledger1.reservedTokens); // 9 input + 20 output = 29
    expect(ledger1.estimatedUsageCostInr).toBe(ledger1.reservedCostInr);

    // Next request needs 29 tokens, only 21 remain after estimated charge -> MUST return 429!
    const blocked = await noUsageApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 20,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      BASE_ENV
    );
    expect(blocked.status).toBe(429);
    expect(OpenAiErrorEnvelopeSchema.parse(await blocked.json()).error.code).toBe(
      "team_token_budget_exceeded"
    );

    // Repeated settlement MUST NOT double-charge
    const secondSettle = await repo.settleUsage({
      teamId: team.teamId,
      ledgerId: ledger1.id,
      outcome: "completed_usage_unavailable"
    });
    expect(secondSettle).toBe(false);
    expect((await repo.getUsagePeriod(team.teamId))?.estimatedTokensUsed).toBe(ledger1.reservedTokens);

    // Overage reconciliation: actual provider usage exceeds reserved tokens & INR
    const overTeam = await repo.provisionTeam({ tokenBudget: 1000, budgetInr: 10 });
    const overApp = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        okJson("openai/gpt-oss-20b", { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 })
    });
    const overRes = await overApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${overTeam.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 10,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_ENV
    );
    expect(overRes.status).toBe(200);
    const overLedger = (await repo.listUsageLedger(overTeam.teamId))[0]!;
    expect(overLedger.status).toBe("completed");
    expect(overLedger.accountingSource).toBe("provider_reported");
    expect(overLedger.totalTokens).toBe(150);
    expect(overLedger.overageTokens).toBe(150 - overLedger.reservedTokens);
    expect(overLedger.overageTokens).toBeGreaterThan(0);
    expect(Number(overLedger.overageCostInr)).toBeGreaterThan(0);
    expect((await repo.getUsagePeriod(overTeam.teamId))?.tokensUsed).toBe(150);
    expect((await repo.getUsagePeriod(overTeam.teamId))?.tokensReserved).toBe(0);
  });

  it("Finding 2: ENFORCE_INR_BUDGET=false does not block on budget exhaustion even when pricing profiles exist", async () => {
    const repo = createInMemoryTeamRepo();
    const tinyBudgetTeam = await repo.provisionTeam({
      tokenBudget: 10_000,
      budgetInr: 0.0001,
      routingPolicy: "cheapest"
    });
    const app = createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        okJson("@cf/zai-org/glm-4.7-flash", {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30
        })
    });

    // With ENFORCE_INR_BUDGET=false + valid pricing: MUST succeed (200), still use cheapest routing (CF),
    // and still record estimated INR cost separately!
    const allowedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tinyBudgetTeam.apiKey}` },
        body: JSON.stringify({
          model: "auto",
          max_completion_tokens: 100,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      { ...BASE_ENV, ENFORCE_INR_BUDGET: "false" }
    );
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    const ledger = (await repo.listUsageLedger(tinyBudgetTeam.teamId))[0]!;
    // (10*0.5 + 20*1.0)/1e6 * 84 = 0.002100 INR
    expect(ledger.estimatedCostInr).toBe("0.002100");

    // With ENFORCE_INR_BUDGET=true + exact same pricing profiles: MUST reject (429)!
    const blockedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tinyBudgetTeam.apiKey}` },
        body: JSON.stringify({
          model: "auto",
          max_completion_tokens: 100,
          messages: [{ role: "user", content: "hello" }]
        })
      },
      { ...BASE_ENV, ENFORCE_INR_BUDGET: "true" }
    );
    expect(blockedRes.status).toBe(429);
    expect(OpenAiErrorEnvelopeSchema.parse(await blockedRes.json()).error.code).toBe(
      "team_spend_budget_exceeded"
    );
  });
});
