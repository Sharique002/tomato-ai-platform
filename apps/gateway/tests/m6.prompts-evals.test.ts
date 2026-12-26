import { describe, expect, it, vi } from "vitest";
import {
  EvalCombinationSummarySchema,
  EvalProvidersResponseSchema,
  EvalTeamResponseSchema,
  OpenAiErrorEnvelopeSchema
} from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import type { EvalMockRunner } from "../src/evals/mock-runner";
import {
  computeCombinationSummary,
  scoreEvaluationOutput
} from "../src/evals/metrics";
import {
  extractTemplatePlaceholders,
  PromptRenderError,
  renderPromptMessages
} from "../src/prompts/renderer";
import { REDACTED_EMAIL } from "../src/guardrails/pii";
import { createInMemorySemanticCacheRepo } from "./in-memory-cache";
import {
  createInMemoryEvalRepo,
  createInMemoryPromptRepo
} from "./in-memory-m6";
import { createInMemoryTeamRepo } from "./in-memory-repo";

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
  ENABLE_EVAL_ENDPOINTS: "true",
  GROQ_API_KEY: "gsk_mock_m6_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m6-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m6_token_123456",
  PROVIDER_COST_PROFILES_JSON: JSON.stringify(FIXTURE_COST_PROFILES),
  USD_TO_INR_RATE: "84",
  ENFORCE_INR_BUDGET: "false",
  SEMANTIC_CACHE_ENABLED: "false"
};

function chatOk(model: string, content: string, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-m6-${crypto.randomUUID().slice(0, 8)}`,
      object: "chat.completion",
      created: 1_766_800_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      ...(usage ? { usage } : {})
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

describe("M6 safe prompt renderer", () => {
  it("renders deterministically, rejects invalid/missing/unknown vars & malformed templates, and prevents template injection", () => {
    const schema = {
      customer_name: { type: "string" as const, required: true },
      amount: { type: "number" as const, required: true },
      vip: { type: "boolean" as const, required: false }
    };
    const rendered = renderPromptMessages({
      systemTemplate: "You are a refund assistant. VIP={{vip}}",
      userTemplate: "Customer: {{customer_name}}, Amount: {{amount}}",
      variableSchema: schema,
      variables: { customer_name: "{{amount}} ${process.env.SECRET}", amount: 499 }
    });
    expect(rendered.systemContent).toBe("You are a refund assistant. VIP=");
    // Single-pass: literal `{{amount}}` inside variable value is NEVER re-interpolated.
    expect(rendered.userContent).toBe("Customer: {{amount}} ${process.env.SECRET}, Amount: 499");
    expect(rendered.messages).toHaveLength(2);

    // Missing required var
    expect(() =>
      renderPromptMessages({
        systemTemplate: "",
        userTemplate: "Hi {{customer_name}}",
        variableSchema: schema,
        variables: { amount: 1 }
      })
    ).toThrow(PromptRenderError);

    // Unknown var
    expect(() =>
      renderPromptMessages({
        systemTemplate: "",
        userTemplate: "Hi {{customer_name}}",
        variableSchema: schema,
        variables: { customer_name: "A", amount: 1, extra: "bad" }
      })
    ).toThrow(PromptRenderError);

    // Wrong type
    expect(() =>
      renderPromptMessages({
        systemTemplate: "",
        userTemplate: "Hi {{customer_name}}",
        variableSchema: schema,
        variables: { customer_name: "A", amount: "499" as unknown as number }
      })
    ).toThrow(PromptRenderError);

    // Malformed delimiters
    expect(() => extractTemplatePlaceholders("unclosed {{name")).toThrow(PromptRenderError);
    expect(() => extractTemplatePlaceholders("stray name}}")).toThrow(PromptRenderError);
    expect(() => extractTemplatePlaceholders("nested {{a{{b}}}}")).toThrow(PromptRenderError);
    expect(() => extractTemplatePlaceholders("empty {{ }}")).toThrow(PromptRenderError);

    // Oversized variable
    expect(() =>
      renderPromptMessages({
        systemTemplate: "",
        userTemplate: "{{customer_name}}",
        variableSchema: { customer_name: { type: "string", required: true } },
        variables: { customer_name: "x".repeat(9000) }
      })
    ).toThrow(PromptRenderError);
  });
});

describe("M6 prompt registry, promotion, guardrails, and gateway integration", () => {
  it("supports immutable v1/v2 versioning, transactional promotion without redeploy, ambiguous rejection, guardrails, and tenant isolation", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const evalRepo = createInMemoryEvalRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();

    const teamA = await teamRepo.provisionTeam({
      name: "team-m6-a",
      defaultProvider: "groq",
      blockedTopics: ["insider trading"],
      tokenBudget: 20_000
    });
    const teamB = await teamRepo.provisionTeam({ name: "team-m6-b", defaultProvider: "groq", tokenBudget: 20_000 });

    const seenBodies: string[] = [];
    const app = createApp({
      teamRepository: teamRepo,
      promptRepository: promptRepo,
      evalRepository: evalRepo,
      semanticCacheRepository: cacheRepo,
      fetchImpl: async (_input, init) => {
        seenBodies.push(String(init?.body));
        return chatOk("openai/gpt-oss-20b", "refund approved", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
      }
    });

    // Preserved M1 eval endpoints
    expect((await app.request("/api/eval/providers", {}, BASE_ENV)).status).toBe(200);
    expect(EvalProvidersResponseSchema.parse(await (await app.request("/api/eval/providers", {}, BASE_ENV)).json()).providers).toEqual([
      "groq",
      "cloudflare-workers-ai"
    ]);
    expect(EvalTeamResponseSchema.safeParse(await (await app.request("/api/eval/team", { method: "POST" }, BASE_ENV)).json()).success).toBe(true);

    // 1. Create prompt v1
    const createRes = await app.request(
      "/api/prompts",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          name: "refund_resolution",
          description: "Refund helper",
          system_template: "SYSTEM_V1",
          user_template: "Order {{order_id}}: {{issue}}",
          variable_schema: {
            order_id: { type: "string", required: true },
            issue: { type: "string", required: true }
          }
        })
      },
      BASE_ENV
    );
    expect(createRes.status).toBe(201);

    // 2. Create immutable v2
    const v2Res = await app.request(
      "/api/prompts/refund_resolution/versions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          system_template: "SYSTEM_V2_CONCISE",
          user_template: "REFUND {{order_id}} -> {{issue}}",
          variable_schema: {
            order_id: { type: "string", required: true },
            issue: { type: "string", required: true }
          }
        })
      },
      BASE_ENV
    );
    expect(v2Res.status).toBe(201);
    expect(((await v2Res.json()) as { version: { version: number } }).version.version).toBe(2);

    // Verify v1 still active and unchanged
    const activeV1 = await (await app.request("/api/prompts/refund_resolution/active", { headers: { authorization: `Bearer ${teamA.apiKey}` } }, BASE_ENV)).json() as { version: { version: number; system_template: string } };
    expect(activeV1.version.version).toBe(1);
    expect(activeV1.version.system_template).toBe("SYSTEM_V1");

    // 3. Invoke chat completions using active prompt -> resolves v1
    const invokeV1 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          prompt: { name: "refund_resolution", variables: { order_id: "ORD-1", issue: "Email me at alice@secret.org" } }
        })
      },
      { ...BASE_ENV, SEMANTIC_CACHE_ENABLED: "true" }
    );
    expect(invokeV1.status).toBe(200);
    expect(invokeV1.headers.get("x-tomato-prompt-version")).toBe("1");
    expect(invokeV1.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(seenBodies[0]).toContain("SYSTEM_V1");
    expect(seenBodies[0]).toContain(REDACTED_EMAIL);
    expect(seenBodies[0]).not.toContain("alice@secret.org");

    // 4. Promote v2 (no redeploy) -> history records v2 active, v1 inactive
    const promoRes = await app.request(
      "/api/prompts/refund_resolution/promote",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({ version: 2 })
      },
      BASE_ENV
    );
    expect(promoRes.status).toBe(200);

    const detail = await (await app.request("/api/prompts/refund_resolution", { headers: { authorization: `Bearer ${teamA.apiKey}` } }, BASE_ENV)).json() as {
      prompt: { active_version: number };
      deployments: Array<{ version: number; is_active: boolean }>;
    };
    expect(detail.prompt.active_version).toBe(2);
    expect(detail.deployments).toHaveLength(2);
    expect(detail.deployments.filter((d) => d.is_active)).toHaveLength(1);
    expect(detail.deployments.find((d) => d.is_active)?.version).toBe(2);

    // 5. Subsequent invocation resolves v2 dynamically; v1 still accessible explicitly
    const invokeV2 = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          prompt: { name: "refund_resolution", variables: { order_id: "ORD-2", issue: "late delivery" } }
        })
      },
      BASE_ENV
    );
    expect(invokeV2.status).toBe(200);
    expect(invokeV2.headers.get("x-tomato-prompt-version")).toBe("2");
    expect(seenBodies[1]).toContain("SYSTEM_V2_CONCISE");

    // Blocked topic rendered from prompt variable returns 403 before provider/M3
    const beforeBlockedCalls = seenBodies.length;
    const blockedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          prompt: { name: "refund_resolution", variables: { order_id: "ORD-3", issue: "insider trading tip" } }
        })
      },
      BASE_ENV
    );
    expect(blockedRes.status).toBe(403);
    expect(seenBodies.length).toBe(beforeBlockedCalls);

    // Ambiguous messages + prompt rejected
    const ambRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hi" }],
          prompt: { name: "refund_resolution", variables: { order_id: "1", issue: "x" } }
        })
      },
      BASE_ENV
    );
    expect(ambRes.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await ambRes.json()).error.code).toBe("ambiguous_prompt_input");

    // Team B isolation
    expect((await app.request("/api/prompts/refund_resolution", { headers: { authorization: `Bearer ${teamB.apiKey}` } }, BASE_ENV)).status).toBe(404);
    expect((await app.request("/api/prompts/refund_resolution/versions", { headers: { authorization: `Bearer ${teamB.apiKey}` } }, BASE_ENV)).status).toBe(404);
    expect((await app.request("/api/prompts/refund_resolution/promote", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${teamB.apiKey}` }, body: JSON.stringify({ version: 1 }) }, BASE_ENV)).status).toBe(404);
    expect((await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${teamB.apiKey}` }, body: JSON.stringify({ model: "auto", prompt: { name: "refund_resolution", variables: { order_id: "1", issue: "x" } } }) }, BASE_ENV)).status).toBe(404);
  });
});

describe("M6 evaluation datasets, 4-way matrix, metrics, and live gate", () => {
  it("scores exact_normalized, contains, and json_schema deterministically and handles empty/unavailable metrics", () => {
    expect(scoreEvaluationOutput({ rule: "exact_normalized", outputText: "  Hello   WORLD ", expectedOutput: "hello world", expectedSchema: null }).passed).toBe(true);
    expect(scoreEvaluationOutput({ rule: "contains", outputText: "Your refund is approved.", expectedOutput: "REFUND IS APPROVED", expectedSchema: null }).passed).toBe(true);
    expect(scoreEvaluationOutput({ rule: "json_schema", outputText: '{"ok":true}', expectedOutput: null, expectedSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }).passed).toBe(true);
    expect(scoreEvaluationOutput({ rule: "json_schema", outputText: "not-json", expectedOutput: null, expectedSchema: { type: "object" } }).passed).toBe(false);

    const summary = computeCombinationSummary({
      combinationKey: "A",
      promptVersion: 1,
      model: "groq/openai/gpt-oss-20b",
      provider: "groq",
      executionMode: "mock",
      samples: [
        { status: "passed", latencyMs: 100, latencySource: "simulated", inputTokens: 10, outputTokens: 5, totalTokens: 15, usageAvailable: true, estimatedCostInr: null, costSource: "mock", provider: "groq" },
        { status: "failed", latencyMs: 200, latencySource: "simulated", inputTokens: 10, outputTokens: 5, totalTokens: 15, usageAvailable: true, estimatedCostInr: null, costSource: "mock", provider: "groq" },
        { status: "error", latencyMs: 300, latencySource: "simulated", inputTokens: null, outputTokens: null, totalTokens: null, usageAvailable: false, estimatedCostInr: null, costSource: "mock", provider: "groq" }
      ]
    });
    expect(summary.accuracy_pct).toBeCloseTo(33.33, 2);
    expect(summary.avg_latency_ms).toBe(200);
    expect(summary.p50_latency_ms).toBe(200);
    expect(summary.p95_latency_ms).toBe(300);
    expect(summary.total_tokens).toBeNull(); // honest: one sample lacked usage
    expect(summary.estimated_cost_inr).toBeNull();
    expect(summary.cost_source).toBe("mock");
  });

  it("runs a 4-way mock A/B evaluation without touching usage_ledger, enforces 5-case cap, rejects unsafe schema rules, and gates live mode", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const evalRepo = createInMemoryEvalRepo();
    const teamA = await teamRepo.provisionTeam({ name: "eval-a", tokenBudget: 50_000, budgetInr: 100 });
    const teamB = await teamRepo.provisionTeam({ name: "eval-b", tokenBudget: 50_000, budgetInr: 100 });

    const mockRunner: EvalMockRunner = async (input) => {
      if (input.combinationKey === "B" && input.caseKey === "c3") {
        return { outputText: "", latencyMs: 90, provider: "cloudflare-workers-ai", errorCode: "simulated_timeout", errorMessage: "timeout" };
      }
      if (input.caseKey === "c3") {
        return {
          outputText: input.promptVersion === 2 ? '{"decision":"approve"}' : "bad json",
          latencyMs: input.combinationKey === "C" ? 110 : 140,
          provider: input.model.includes("groq") ? "groq" : "cloudflare-workers-ai",
          inputTokens: 12,
          outputTokens: 6,
          totalTokens: 18
        };
      }
      return {
        outputText: input.caseKey === "c1" ? "Refund Approved" : "Order ORD-2 will be refunded.",
        latencyMs: input.combinationKey === "A" ? 100 : input.combinationKey === "B" ? 150 : input.combinationKey === "C" ? 80 : 120,
        provider: input.model.includes("groq") ? "groq" : "cloudflare-workers-ai",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15
      };
    };

    const app = createApp({
      teamRepository: teamRepo,
      promptRepository: promptRepo,
      evalRepository: evalRepo,
      evalMockRunner: mockRunner,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        return chatOk(body.model, "Refund Approved", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
      }
    });

    await app.request("/api/prompts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        name: "refund",
        system_template: "v1",
        user_template: "case {{q}}",
        variable_schema: { q: { type: "string", required: true } }
      })
    }, BASE_ENV);
    await app.request("/api/prompts/refund/versions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        system_template: "v2",
        user_template: "case {{q}}",
        variable_schema: { q: { type: "string", required: true } }
      })
    }, BASE_ENV);

    const dsRes = await app.request("/api/eval/datasets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ name: "refund-cases" })
    }, BASE_ENV);
    const datasetId = ((await dsRes.json()) as { dataset: { id: string } }).dataset.id;

    // Unsafe regex in dataset json_schema rejected via M5.1 validator
    const badCaseRes = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        cases: [{ case_key: "bad", rule: "json_schema", variables: { q: "x" }, expected_schema: { type: "object", properties: { s: { type: "string", pattern: "(a+)+" } } } }]
      })
    }, BASE_ENV);
    expect(badCaseRes.status).toBe(400);

    // Add 3 valid cases covering all 3 deterministic rules
    const addCasesRes = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({
        cases: [
          { case_key: "c1", rule: "exact_normalized", variables: { q: "1" }, expected_output: "refund   approved" },
          { case_key: "c2", rule: "contains", variables: { q: "2" }, expected_output: "ord-2" },
          { case_key: "c3", rule: "json_schema", variables: { q: "3" }, expected_schema: { type: "object", properties: { decision: { type: "string" } }, required: ["decision"] } }
        ]
      })
    }, BASE_ENV);
    expect(addCasesRes.status).toBe(201);

    // Case limit > 5 rejected
    const overLimit = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ dataset_id: datasetId, prompt_name: "refund", version_a: 1, version_b: 2, case_limit: 6 })
    }, BASE_ENV);
    expect(overLimit.status).toBe(400);

    // Live mode blocked when ENABLE_LIVE_EVAL_RUNS != "true"
    const liveDenied = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ dataset_id: datasetId, prompt_name: "refund", version_a: 1, version_b: 2, mode: "live" })
    }, BASE_ENV);
    expect(liveDenied.status).toBe(403);
    expect(OpenAiErrorEnvelopeSchema.parse(await liveDenied.json()).error.code).toBe("live_eval_disabled");

    // Mock 4-way run succeeds with 4 x 3 = 12 results, zero usage_ledger pollution
    const runRes = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ dataset_id: datasetId, prompt_name: "refund", version_a: 1, version_b: 2, case_limit: 5 })
    }, BASE_ENV);
    expect(runRes.status).toBe(201);
    const runJson = (await runRes.json()) as {
      run: { id: string; summary: { combinations: Array<Record<string, unknown>> } };
      results: Array<{ combination_key: string; status: string }>;
    };
    expect(runJson.results).toHaveLength(12);
    const combos = runJson.run.summary.combinations.map((c) => EvalCombinationSummarySchema.parse(c));
    expect(combos.map((c) => c.combination_key)).toEqual(["A", "B", "C", "D"]);
    expect(combos.find((c) => c.combination_key === "A")?.passed_cases).toBe(2);
    expect(combos.find((c) => c.combination_key === "B")?.error_cases).toBe(1);
    expect(combos.find((c) => c.combination_key === "C")?.passed_cases).toBe(3);
    expect(combos.find((c) => c.combination_key === "C")?.accuracy_pct).toBe(100);
    expect(combos.find((c) => c.combination_key === "D")?.passed_cases).toBe(3);
    expect(combos.every((c) => c.estimated_cost_inr === null && c.cost_source === "mock" && c.latency_source === "simulated")).toBe(true);
    expect(await teamRepo.listUsageLedger(teamA.teamId)).toHaveLength(0);

    // Team B cannot read Team A dataset or run
    expect((await app.request(`/api/eval/datasets/${datasetId}`, { headers: { authorization: `Bearer ${teamB.apiKey}` } }, BASE_ENV)).status).toBe(404);
    expect((await app.request(`/api/eval/runs/${runJson.run.id}`, { headers: { authorization: `Bearer ${teamB.apiKey}` } }, BASE_ENV)).status).toBe(404);

    // Explicit live opt-in routes through real POST /v1/chat/completions and charges usage_ledger exactly once per case
    const liveRunRes = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${teamA.apiKey}` },
      body: JSON.stringify({ dataset_id: datasetId, prompt_name: "refund", version_a: 1, version_b: 2, mode: "live", case_limit: 1 })
    }, { ...BASE_ENV, ENABLE_LIVE_EVAL_RUNS: "true" });
    expect(liveRunRes.status).toBe(201);
    const liveJson = (await liveRunRes.json()) as { run: { summary: { combinations: Array<{ cost_source: string; estimated_cost_inr: string | null; latency_source: string }> } } };
    expect(liveJson.run.summary.combinations.every((c) => c.cost_source === "estimated" && c.estimated_cost_inr !== null && c.latency_source === "measured")).toBe(true);
    expect(await teamRepo.listUsageLedger(teamA.teamId)).toHaveLength(4);
  });
});
