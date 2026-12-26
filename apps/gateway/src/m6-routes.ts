import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  AddEvalDatasetCasesRequestSchema,
  CreateEvalDatasetRequestSchema,
  CreateEvalRunRequestSchema,
  CreatePromptRequestSchema,
  CreatePromptVersionRequestSchema,
  MAX_EVAL_CASES_PER_RUN,
  PromotePromptRequestSchema,
  PromptNameSchema,
  createOpenAiError,
  type OpenAiErrorEnvelope,
  type TeamPolicy
} from "@tomato-ai/contracts";
import {
  EvalRepositoryError,
  PromptRegistryError,
  type EvalRepository,
  type PromptRepository
} from "@tomato-ai/db";
import { z } from "zod";
import { defaultEvalMockRunner, type EvalMockRunner } from "./evals/mock-runner";
import {
  EvalRunExecutionError,
  runFourWayEvaluation,
  type ExecuteLiveEvalFn
} from "./evals/runner";
import type { GatewayBindings, GatewayHonoEnv } from "./env";
import { compileResponseJsonSchema } from "./guardrails/json-schema";
import { PromptRenderError, validatePromptTemplateDefinition } from "./prompts/renderer";

export interface AuthSuccess {
  readonly ok: true;
  readonly auth: {
    readonly teamId: string;
    readonly apiKeyId: string;
    readonly keyRpmLimit: number;
    readonly policy: TeamPolicy;
  };
}

export interface AuthFailure {
  readonly ok: false;
  readonly status: ContentfulStatusCode;
  readonly body: OpenAiErrorEnvelope;
}

export type AuthenticateFn = (
  authHeader: string | undefined,
  env: GatewayBindings
) => Promise<AuthSuccess | AuthFailure>;

const UuidParamSchema = z.string().uuid();

function handlePromptError(err: unknown): { status: ContentfulStatusCode; body: OpenAiErrorEnvelope } {
  if (err instanceof PromptRenderError) {
    return { status: 400, body: createOpenAiError(err.message, "invalid_request_error", err.code) };
  }
  if (err instanceof PromptRegistryError) {
    if (err.code === "prompt_already_exists") {
      return { status: 409, body: createOpenAiError(err.message, "invalid_request_error", err.code) };
    }
    return { status: 404, body: createOpenAiError(err.message, "not_found_error", err.code) };
  }
  return { status: 500, body: createOpenAiError("Prompt registry backend error.", "api_error", "prompt_registry_backend_error") };
}

function handleEvalError(err: unknown): { status: ContentfulStatusCode; body: OpenAiErrorEnvelope } {
  if (err instanceof EvalRepositoryError) {
    if (err.code === "dataset_not_found" || err.code === "eval_run_not_found") {
      return { status: 404, body: createOpenAiError(err.message, "not_found_error", err.code) };
    }
    if (err.code === "dataset_case_limit_exceeded") {
      return { status: 400, body: createOpenAiError(err.message, "invalid_request_error", err.code) };
    }
    return { status: 409, body: createOpenAiError(err.message, "invalid_request_error", err.code) };
  }
  return { status: 500, body: createOpenAiError("Evaluation backend error.", "api_error", "eval_backend_error") };
}

async function parseJsonBody(c: { req: { json: () => Promise<unknown> } }) {
  try {
    return { ok: true as const, data: await c.req.json() };
  } catch {
    return {
      ok: false as const,
      body: createOpenAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json")
    };
  }
}

export function registerM6Routes(params: {
  app: Hono<GatewayHonoEnv>;
  authenticateRequest: AuthenticateFn;
  getPromptRepository: (env: GatewayBindings) => PromptRepository | null;
  getEvalRepository: (env: GatewayBindings) => EvalRepository | null;
  executeLiveEval: ExecuteLiveEvalFn;
  evalMockRunner?: EvalMockRunner;
}): void {
  const { app, authenticateRequest, getPromptRepository, getEvalRepository, executeLiveEval } = params;
  const mockRunner = params.evalMockRunner ?? defaultEvalMockRunner;

  const requirePrompts = async (authHeader: string | undefined, env: GatewayBindings) => {
    const authOutcome = await authenticateRequest(authHeader, env);
    if (!authOutcome.ok) return authOutcome;
    const repo = getPromptRepository(env);
    if (!repo) {
      return {
        ok: false as const,
        status: 503 as ContentfulStatusCode,
        body: createOpenAiError("Database is not configured for prompt registry.", "api_error", "database_not_configured")
      };
    }
    return { ok: true as const, auth: authOutcome.auth, repo };
  };

  const requireEvals = async (authHeader: string | undefined, env: GatewayBindings) => {
    const authOutcome = await authenticateRequest(authHeader, env);
    if (!authOutcome.ok) return authOutcome;
    const evalRepo = getEvalRepository(env);
    const promptRepo = getPromptRepository(env);
    if (!evalRepo || !promptRepo) {
      return {
        ok: false as const,
        status: 503 as ContentfulStatusCode,
        body: createOpenAiError("Database is not configured for evaluations.", "api_error", "database_not_configured")
      };
    }
    return { ok: true as const, auth: authOutcome.auth, evalRepo, promptRepo };
  };

  app.post("/api/prompts", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = CreatePromptRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid prompt payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    try {
      validatePromptTemplateDefinition({
        systemTemplate: parsed.data.system_template,
        userTemplate: parsed.data.user_template,
        variableSchema: parsed.data.variable_schema
      });
      const created = await ctx.repo.createPrompt({
        teamId: ctx.auth.teamId,
        name: parsed.data.name,
        description: parsed.data.description,
        systemTemplate: parsed.data.system_template,
        userTemplate: parsed.data.user_template,
        variableSchema: parsed.data.variable_schema,
        metadata: parsed.data.metadata,
        createdBy: ctx.auth.apiKeyId
      });
      return c.json(created, 201);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/prompts", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    try {
      return c.json({ prompts: await ctx.repo.listPrompts(ctx.auth.teamId) }, 200);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/prompts/:name", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const nameParsed = PromptNameSchema.safeParse(c.req.param("name"));
    if (!nameParsed.success) {
      return c.json(createOpenAiError("Invalid prompt name.", "invalid_request_error", "invalid_prompt_name"), 400);
    }
    try {
      const prompt = await ctx.repo.getPromptByName(ctx.auth.teamId, nameParsed.data);
      if (!prompt) return c.json(createOpenAiError("Prompt not found.", "not_found_error", "prompt_not_found"), 404);
      const deployments = (await ctx.repo.listDeployments(ctx.auth.teamId, nameParsed.data)) ?? [];
      return c.json({ prompt, deployments }, 200);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.post("/api/prompts/:name/versions", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const nameParsed = PromptNameSchema.safeParse(c.req.param("name"));
    if (!nameParsed.success) {
      return c.json(createOpenAiError("Invalid prompt name.", "invalid_request_error", "invalid_prompt_name"), 400);
    }
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = CreatePromptVersionRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid prompt version payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    try {
      validatePromptTemplateDefinition({
        systemTemplate: parsed.data.system_template,
        userTemplate: parsed.data.user_template,
        variableSchema: parsed.data.variable_schema
      });
      const version = await ctx.repo.createPromptVersion({
        teamId: ctx.auth.teamId,
        name: nameParsed.data,
        systemTemplate: parsed.data.system_template,
        userTemplate: parsed.data.user_template,
        variableSchema: parsed.data.variable_schema,
        metadata: parsed.data.metadata,
        createdBy: ctx.auth.apiKeyId
      });
      return c.json({ version }, 201);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/prompts/:name/versions", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const nameParsed = PromptNameSchema.safeParse(c.req.param("name"));
    if (!nameParsed.success) {
      return c.json(createOpenAiError("Invalid prompt name.", "invalid_request_error", "invalid_prompt_name"), 400);
    }
    try {
      const versions = await ctx.repo.listPromptVersions(ctx.auth.teamId, nameParsed.data);
      if (!versions) return c.json(createOpenAiError("Prompt not found.", "not_found_error", "prompt_not_found"), 404);
      return c.json({ versions }, 200);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/prompts/:name/active", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const nameParsed = PromptNameSchema.safeParse(c.req.param("name"));
    if (!nameParsed.success) {
      return c.json(createOpenAiError("Invalid prompt name.", "invalid_request_error", "invalid_prompt_name"), 400);
    }
    try {
      const active = await ctx.repo.getActivePromptVersion(ctx.auth.teamId, nameParsed.data);
      if (!active) return c.json(createOpenAiError("Active prompt version not found.", "not_found_error", "prompt_not_found"), 404);
      return c.json(active, 200);
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.post("/api/prompts/:name/promote", async (c) => {
    const ctx = await requirePrompts(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const nameParsed = PromptNameSchema.safeParse(c.req.param("name"));
    if (!nameParsed.success) {
      return c.json(createOpenAiError("Invalid prompt name.", "invalid_request_error", "invalid_prompt_name"), 400);
    }
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = PromotePromptRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid promote payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    try {
      return c.json(
        await ctx.repo.promotePromptVersion({
          teamId: ctx.auth.teamId,
          name: nameParsed.data,
          version: parsed.data.version,
          promotedBy: ctx.auth.apiKeyId
        }),
        200
      );
    } catch (err) {
      const m = handlePromptError(err);
      return c.json(m.body, m.status);
    }
  });

  app.post("/api/eval/datasets", async (c) => {
    const ctx = await requireEvals(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = CreateEvalDatasetRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid dataset payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    try {
      const dataset = await ctx.evalRepo.createDataset({
        teamId: ctx.auth.teamId,
        name: parsed.data.name,
        description: parsed.data.description,
        metadata: parsed.data.metadata,
        createdBy: ctx.auth.apiKeyId
      });
      return c.json({ dataset }, 201);
    } catch (err) {
      const m = handleEvalError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/eval/datasets", async (c) => {
    const ctx = await requireEvals(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    try {
      return c.json({ datasets: await ctx.evalRepo.listDatasets(ctx.auth.teamId) }, 200);
    } catch (err) {
      const m = handleEvalError(err);
      return c.json(m.body, m.status);
    }
  });

  app.get("/api/eval/datasets/:id", async (c) => {
    const ctx = await requireEvals(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const idParsed = UuidParamSchema.safeParse(c.req.param("id"));
    if (!idParsed.success) {
      return c.json(createOpenAiError("Invalid dataset ID.", "invalid_request_error", "invalid_dataset_id"), 400);
    }
    try {
      const data = await ctx.evalRepo.getDatasetWithCases(ctx.auth.teamId, idParsed.data);
      if (!data) return c.json(createOpenAiError("Dataset not found.", "not_found_error", "dataset_not_found"), 404);
      return c.json(data, 200);
    } catch (err) {
      const m = handleEvalError(err);
      return c.json(m.body, m.status);
    }
  });

  app.post("/api/eval/datasets/:id/cases", async (c) => {
    const ctx = await requireEvals(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const idParsed = UuidParamSchema.safeParse(c.req.param("id"));
    if (!idParsed.success) {
      return c.json(createOpenAiError("Invalid dataset ID.", "invalid_request_error", "invalid_dataset_id"), 400);
    }
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = AddEvalDatasetCasesRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid dataset cases payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    for (const item of parsed.data.cases) {
      if (item.rule === "json_schema" && item.expected_schema) {
        const compiled = compileResponseJsonSchema(item.case_key, item.expected_schema);
        if (!compiled.ok) {
          return c.json(createOpenAiError(compiled.error, "invalid_request_error", "invalid_json_schema", `cases.${item.case_key}.expected_schema`), 400);
        }
      }
    }
    try {
      const cases = await ctx.evalRepo.addDatasetCases(ctx.auth.teamId, idParsed.data, parsed.data.cases);
      return c.json({ cases }, 201);
    } catch (err) {
      const m = handleEvalError(err);
      return c.json(m.body, m.status);
    }
  });

  app.post("/api/eval/runs", async (c) => {
    const env = c.env ?? {};
    const authHeader = c.req.header("authorization");
    const ctx = await requireEvals(authHeader, env);
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const json = await parseJsonBody(c);
    if (!json.ok) return c.json(json.body, 400);
    const parsed = CreateEvalRunRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return c.json(createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid evaluation run payload.", "invalid_request_error", "schema_validation_failed"), 400);
    }
    const req = parsed.data;
    if (req.mode === "live" && env.ENABLE_LIVE_EVAL_RUNS !== "true") {
      return c.json(createOpenAiError("Live evaluation runs require explicit ENABLE_LIVE_EVAL_RUNS=true.", "permission_error", "live_eval_disabled"), 403);
    }
    const datasetData = await ctx.evalRepo.getDatasetWithCases(ctx.auth.teamId, req.dataset_id);
    if (!datasetData) {
      return c.json(createOpenAiError("Dataset not found.", "not_found_error", "dataset_not_found"), 404);
    }
    const cases = datasetData.cases.slice(0, Math.min(req.case_limit, MAX_EVAL_CASES_PER_RUN));
    if (cases.length === 0) {
      return c.json(createOpenAiError("Dataset has no test cases to evaluate.", "invalid_request_error", "empty_dataset"), 400);
    }
    const verA = await ctx.promptRepo.getPromptVersion(ctx.auth.teamId, req.prompt_name, req.version_a);
    const verB = await ctx.promptRepo.getPromptVersion(ctx.auth.teamId, req.prompt_name, req.version_b);
    if (!verA || !verB) {
      return c.json(createOpenAiError("One or both requested prompt versions were not found.", "not_found_error", "prompt_version_not_found"), 404);
    }
    const run = await ctx.evalRepo.createRun({
      teamId: ctx.auth.teamId,
      datasetId: datasetData.dataset.id,
      promptId: verA.prompt.id,
      versionAId: verA.version.id,
      versionA: verA.version.version,
      versionBId: verB.version.id,
      versionB: verB.version.version,
      modelA: req.model_a,
      modelB: req.model_b,
      executionMode: req.mode,
      caseLimit: req.case_limit,
      createdBy: ctx.auth.apiKeyId
    });
    try {
      const out = await runFourWayEvaluation({
        env,
        authHeader,
        baseRequestId: c.get("requestId"),
        teamId: ctx.auth.teamId,
        teamPolicy: ctx.auth.policy,
        evalRepo: ctx.evalRepo,
        run,
        datasetId: datasetData.dataset.id,
        cases,
        versionA: verA.version,
        versionB: verB.version,
        modelA: req.model_a,
        modelB: req.model_b,
        mode: req.mode,
        temperature: req.temperature,
        maxCompletionTokens: req.max_completion_tokens,
        executeLiveEval,
        mockRunner
      });
      return c.json(out, 201);
    } catch (err) {
      if (!(err instanceof EvalRunExecutionError && err.finalized)) {
        await ctx.evalRepo
          .completeRun({
            teamId: ctx.auth.teamId,
            runId: run.id,
            status: "failed",
            summary: {
              combinations: [],
              error_code: "eval_run_failed",
              error_message: "Evaluation run terminated due to an internal error."
            }
          })
          .catch(() => {});
      }
      return c.json(
        createOpenAiError(
          "Evaluation run failed before completion.",
          "api_error",
          "eval_run_failed"
        ),
        500
      );
    }
  });

  app.get("/api/eval/runs/:id", async (c) => {
    const ctx = await requireEvals(c.req.header("authorization"), c.env ?? {});
    if (!ctx.ok) return c.json(ctx.body, ctx.status);
    const idParsed = UuidParamSchema.safeParse(c.req.param("id"));
    if (!idParsed.success) {
      return c.json(createOpenAiError("Invalid evaluation run ID.", "invalid_request_error", "invalid_run_id"), 400);
    }
    try {
      const data = await ctx.evalRepo.getRunWithResults(ctx.auth.teamId, idParsed.data);
      if (!data) return c.json(createOpenAiError("Evaluation run not found.", "not_found_error", "eval_run_not_found"), 404);
      return c.json(data, 200);
    } catch (err) {
      const m = handleEvalError(err);
      return c.json(m.body, m.status);
    }
  });
}
