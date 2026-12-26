import { describe, expect, it } from "vitest";
import { OpenAiErrorEnvelopeSchema } from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import { runFourWayEvaluation, EvalRunExecutionError } from "../src/evals/runner";
import {
  createInMemoryEvalRepo,
  createInMemoryPromptRepo
} from "./in-memory-m6";
import { createInMemoryTeamRepo } from "./in-memory-repo";

const BASE_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  ENABLE_LIVE_EVAL_RUNS: "true",
  GROQ_API_KEY: "gsk_mock_m61_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m61-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m61_token_123456",
  SEMANTIC_CACHE_ENABLED: "false"
};

function makeCases(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    case_key: `${prefix}_${i + 1}`,
    rule: "exact_normalized" as const,
    variables: { q: `case-${i + 1}` },
    expected_output: "ok",
    metadata: {}
  }));
}

describe("M6.1 dataset-wide 50-case limit", () => {
  it("enforces MAX_EVAL_CASES_PER_DATASET=50 atomically across batches with zero partial inserts and preserves duplicate-key checks", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const evalRepo = createInMemoryEvalRepo();
    const team = await teamRepo.provisionTeam({ name: "m61-ds-limit" });

    const app = createApp({
      teamRepository: teamRepo,
      promptRepository: promptRepo,
      evalRepository: evalRepo
    });

    const dsRes = await app.request("/api/eval/datasets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ name: "limit-test" })
    }, BASE_ENV);
    expect(dsRes.status).toBe(201);
    const datasetId = ((await dsRes.json()) as { dataset: { id: string } }).dataset.id;

    // 1. Add 48 cases
    const add48 = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ cases: makeCases("init", 48) })
    }, BASE_ENV);
    expect(add48.status).toBe(201);

    // 2. Crossing batch (48 + 5 = 53 > 50) rejected atomically (no partial insert)
    const cross = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ cases: makeCases("cross", 5) })
    }, BASE_ENV);
    expect(cross.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await cross.json()).error.code).toBe(
      "dataset_case_limit_exceeded"
    );
    expect((await evalRepo.getDatasetWithCases(team.teamId, datasetId))?.cases).toHaveLength(48);

    // 3. Duplicate key inside batch rejected atomically
    const dup = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({
        cases: [...makeCases("unique_ok", 1), ...makeCases("init", 1)]
      })
    }, BASE_ENV);
    expect(dup.status).toBe(409);
    expect(OpenAiErrorEnvelopeSchema.parse(await dup.json()).error.code).toBe(
      "dataset_case_conflict"
    );
    expect((await evalRepo.getDatasetWithCases(team.teamId, datasetId))?.cases).toHaveLength(48);

    // 4. Add exactly 2 more (48 + 2 = 50) succeeds
    const add2 = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ cases: makeCases("fill", 2) })
    }, BASE_ENV);
    expect(add2.status).toBe(201);
    expect((await evalRepo.getDatasetWithCases(team.teamId, datasetId))?.cases).toHaveLength(50);

    // 5. Adding 1 more after 50 rejected cleanly
    const add51 = await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ cases: makeCases("overflow", 1) })
    }, BASE_ENV);
    expect(add51.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await add51.json()).error.code).toBe(
      "dataset_case_limit_exceeded"
    );
    expect((await evalRepo.getDatasetWithCases(team.teamId, datasetId))?.cases).toHaveLength(50);
  });
});

describe("M6.1 evaluation run failure handling", () => {
  it("catches rejected executeLiveEval with secret redaction, isolates provider errors, and completes remaining combinations", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const evalRepo = createInMemoryEvalRepo();
    const team = await teamRepo.provisionTeam({ name: "m61-live-err", tokenBudget: 50_000 });
    const p = await promptRepo.createPrompt({
      teamId: team.teamId,
      name: "p1",
      description: "",
      systemTemplate: "sys",
      userTemplate: "{{q}}",
      variableSchema: { q: { type: "string", required: true } },
      metadata: {}
    });
    const ds = await evalRepo.createDataset({ teamId: team.teamId, name: "ds1", description: "", metadata: {} });
    const cases = await evalRepo.addDatasetCases(team.teamId, ds.id, makeCases("c", 1));
    const run = await evalRepo.createRun({
      teamId: team.teamId,
      datasetId: ds.id,
      promptId: p.prompt.id,
      versionAId: p.version.id,
      versionA: 1,
      versionBId: p.version.id,
      versionB: 1,
      modelA: "groq/openai/gpt-oss-20b",
      modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
      executionMode: "live",
      caseLimit: 1
    });

    const out = await runFourWayEvaluation({
      env: BASE_ENV,
      authHeader: `Bearer ${team.apiKey}`,
      baseRequestId: "req-m61-err",
      teamId: team.teamId,
      teamPolicy: team.policy,
      evalRepo,
      run,
      datasetId: ds.id,
      cases,
      versionA: p.version,
      versionB: p.version,
      modelA: "groq/openai/gpt-oss-20b",
      modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
      mode: "live",
      mockRunner: async () => { throw new Error("unused"); },
      executeLiveEval: async ({ requestId }) => {
        if (requestId.includes(":ev:B:")) {
          throw new Error("Network boom with Bearer tmt_secret_do_not_leak_987654 and gsk_secret_key_999999");
        }
        if (requestId.includes(":ev:C:")) {
          return {
            ok: false,
            status: 503,
            outputText: null,
            provider: "groq",
            latencyMs: 55,
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            usageAvailable: false,
            estimatedCostInr: null,
            costSource: "unavailable",
            errorCode: "provider_unavailable",
            errorMessage: "Provider unavailable"
          };
        }
        return {
          ok: true,
          status: 200,
          outputText: "ok",
          provider: "groq",
          latencyMs: 42,
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 7,
          usageAvailable: true,
          estimatedCostInr: null,
          costSource: "unavailable",
          errorCode: null,
          errorMessage: null
        };
      }
    });

    expect(out.run.status).toBe("completed");
    expect(out.run.completed_at).not.toBeNull();
    expect(out.results).toHaveLength(4);
    const b = out.results.find((r) => r.combination_key === "B")!;
    expect(b.status).toBe("error");
    expect(b.error_code).toBe("live_eval_exception");
    expect(b.error_message).not.toContain("tmt_secret_do_not_leak_987654");
    expect(b.error_message).not.toContain("gsk_secret_key_999999");
    expect(out.results.find((r) => r.combination_key === "C")?.error_code).toBe("provider_unavailable");
    expect(out.results.find((r) => r.combination_key === "A")?.status).toBe("passed");
    expect(out.results.find((r) => r.combination_key === "D")?.status).toBe("passed");
  });

  it("transitions run to failed with completed_at populated and preserves prior results when recordResult throws", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const baseEvalRepo = createInMemoryEvalRepo();
    const team = await teamRepo.provisionTeam({ name: "m61-persist-fail" });

    const flakyEvalRepo = {
      ...baseEvalRepo,
      async recordResult(input: Parameters<typeof baseEvalRepo.recordResult>[0]) {
        if (input.combinationKey === "B") {
          throw new Error("DB write failure with Bearer tmt_db_leak_1234567890");
        }
        return baseEvalRepo.recordResult(input);
      }
    };

    const app = createApp({
      teamRepository: teamRepo,
      promptRepository: promptRepo,
      evalRepository: flakyEvalRepo,
      evalMockRunner: async () => ({
        outputText: "ok",
        latencyMs: 50,
        provider: "groq",
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6
      })
    });

    await app.request("/api/prompts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({
        name: "pfail",
        system_template: "s",
        user_template: "{{q}}",
        variable_schema: { q: { type: "string", required: true } }
      })
    }, BASE_ENV);
    const dsRes = await app.request("/api/eval/datasets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ name: "dsfail" })
    }, BASE_ENV);
    const datasetId = ((await dsRes.json()) as { dataset: { id: string } }).dataset.id;
    await app.request(`/api/eval/datasets/${datasetId}/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ cases: makeCases("c", 1) })
    }, BASE_ENV);

    const runRes = await app.request("/api/eval/runs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ dataset_id: datasetId, prompt_name: "pfail", version_a: 1, version_b: 1 })
    }, BASE_ENV);
    expect(runRes.status).toBe(500);
    expect(OpenAiErrorEnvelopeSchema.parse(await runRes.json()).error.code).toBe("eval_run_failed");

    // Verify run was persisted as failed (never left running!) with combo A preserved
    const directRun = await baseEvalRepo.getDatasetWithCases(team.teamId, datasetId);
    expect(directRun?.cases).toHaveLength(1);
    const promptRec = await promptRepo.getPromptByName(team.teamId, "pfail");
    const ver = await promptRepo.getActivePromptVersion(team.teamId, "pfail");
    const directTestRun = await baseEvalRepo.createRun({
      teamId: team.teamId,
      datasetId,
      promptId: promptRec!.id,
      versionAId: ver!.version.id,
      versionA: 1,
      versionBId: ver!.version.id,
      versionB: 1,
      modelA: "groq/openai/gpt-oss-20b",
      modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
      executionMode: "mock",
      caseLimit: 1
    });
    await expect(
      runFourWayEvaluation({
        env: BASE_ENV,
        authHeader: `Bearer ${team.apiKey}`,
        baseRequestId: "req-fail-direct",
        teamId: team.teamId,
        teamPolicy: team.policy,
        evalRepo: flakyEvalRepo,
        run: directTestRun,
        datasetId,
        cases: directRun!.cases,
        versionA: ver!.version,
        versionB: ver!.version,
        modelA: "groq/openai/gpt-oss-20b",
        modelB: "cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash",
        mode: "mock",
        executeLiveEval: async () => { throw new Error("unused"); },
        mockRunner: async () => ({ outputText: "ok", latencyMs: 50, provider: "groq" })
      })
    ).rejects.toBeInstanceOf(EvalRunExecutionError);

    const saved = await baseEvalRepo.getRunWithResults(team.teamId, directTestRun.id);
    expect(saved?.run.status).toBe("failed");
    expect(saved?.run.completed_at).not.toBeNull();
    expect(saved?.run.summary.error_code).toBe("eval_run_failed");
    expect(saved?.run.summary.error_message).not.toContain("tmt_db_leak_1234567890");
    expect(saved?.results).toHaveLength(1);
    expect(saved?.results[0]?.combination_key).toBe("A");
  });
});
