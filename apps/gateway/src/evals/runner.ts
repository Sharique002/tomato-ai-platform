import {
  ChatCompletionRequestSchema,
  type ChatCompletionRequest,
  type EvalCombinationKey,
  type EvalCombinationSummary,
  type EvalExecutionMode,
  type ProviderId,
  type TeamPolicy
} from "@tomato-ai/contracts";
import type {
  EvalDatasetCaseRecord,
  EvalRepository,
  EvalResultRecord,
  EvalRunRecord,
  RecordEvalResultInput
} from "@tomato-ai/db";
import type { GatewayBindings } from "../env";
import { hasBlockedTopic } from "../guardrails/blocked-topics";
import { redactRequestPii, redactTextPii, UnsafeGuardrailPayloadError } from "../guardrails/pii";
import { PromptRenderError, renderPromptMessages } from "../prompts/renderer";
import { resolveProviderAndModel } from "../routing";
import {
  computeCombinationSummary,
  scoreEvaluationOutput,
  type CombinationCaseMetricSample
} from "./metrics";
import type { EvalMockRunner } from "./mock-runner";

export interface LiveEvalChatResult {
  readonly ok: boolean;
  readonly status: number;
  readonly outputText: string | null;
  readonly provider: ProviderId | null;
  readonly latencyMs: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly usageAvailable: boolean;
  readonly estimatedCostInr: string | null;
  readonly costSource: "estimated" | "unavailable";
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export type ExecuteLiveEvalFn = (params: {
  env: GatewayBindings;
  authHeader: string | undefined;
  requestId: string;
  body: ChatCompletionRequest;
}) => Promise<LiveEvalChatResult>;

export interface PromptVersionRef {
  readonly id: string;
  readonly version: number;
  readonly system_template: string;
  readonly user_template: string;
  readonly variable_schema: Parameters<typeof renderPromptMessages>[0]["variableSchema"];
}

export class EvalRunExecutionError extends Error {
  constructor(
    readonly runId: string,
    readonly finalized: boolean,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "EvalRunExecutionError";
  }
}

function sanitizeErr(raw: string): string {
  return redactTextPii(raw)
    .text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:tmt|gsk)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_SECRET]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_SECRET]")
    .slice(0, 512);
}

/**
 * Runs the bounded 4-way evaluation matrix sequentially (A: vA/mA, B: vA/mB, C: vB/mA, D: vB/mB).
 * Never aborts unrelated combinations on a single case failure.
 */
export async function runFourWayEvaluation(params: {
  env: GatewayBindings;
  authHeader: string | undefined;
  baseRequestId: string;
  teamId: string;
  teamPolicy: TeamPolicy;
  evalRepo: EvalRepository;
  run: EvalRunRecord;
  datasetId: string;
  cases: readonly EvalDatasetCaseRecord[];
  versionA: PromptVersionRef;
  versionB: PromptVersionRef;
  modelA: string;
  modelB: string;
  mode: EvalExecutionMode;
  temperature?: number;
  maxCompletionTokens?: number;
  executeLiveEval: ExecuteLiveEvalFn;
  mockRunner: EvalMockRunner;
}): Promise<{ run: EvalRunRecord; results: EvalResultRecord[] }> {
  const {
    env,
    authHeader,
    baseRequestId,
    teamId,
    teamPolicy,
    evalRepo,
    run,
    datasetId,
    cases,
    versionA,
    versionB,
    modelA,
    modelB,
    mode,
    temperature,
    maxCompletionTokens,
    executeLiveEval,
    mockRunner
  } = params;

  const matrix: Array<{ key: EvalCombinationKey; version: PromptVersionRef; model: string }> = [
    { key: "A", version: versionA, model: modelA },
    { key: "B", version: versionA, model: modelB },
    { key: "C", version: versionB, model: modelA },
    { key: "D", version: versionB, model: modelB }
  ];

  const allResults: EvalResultRecord[] = [];
  const summaries: EvalCombinationSummary[] = [];
  let finalized = false;

  try {
  for (const combo of matrix) {
    const samples: CombinationCaseMetricSample[] = [];
    const resolvedModel = resolveProviderAndModel(combo.model);
    const defaultProvider: ProviderId | null = resolvedModel?.provider ?? null;
    const defaultLatencySource = mode === "mock" ? "simulated" : "measured";
    const defaultCostSource = mode === "mock" ? "mock" : "unavailable";

    const pushError = async (
      caseId: string,
      errorCode: string,
      errorMessage: string,
      extra?: Partial<RecordEvalResultInput>
    ) => {
      const rec = await evalRepo.recordResult({
        teamId,
        runId: run.id,
        datasetId,
        caseId,
        combinationKey: combo.key,
        promptVersionId: combo.version.id,
        promptVersion: combo.version.version,
        provider: extra?.provider ?? defaultProvider,
        model: combo.model,
        executionMode: mode,
        status: "error",
        outputText: null,
        latencyMs: extra?.latencyMs ?? null,
        latencySource: extra?.latencySource ?? defaultLatencySource,
        inputTokens: extra?.inputTokens ?? null,
        outputTokens: extra?.outputTokens ?? null,
        totalTokens: extra?.totalTokens ?? null,
        usageAvailable: extra?.usageAvailable ?? false,
        estimatedCostInr: extra?.estimatedCostInr ?? null,
        costSource: extra?.costSource ?? defaultCostSource,
        errorCode,
        errorMessage: sanitizeErr(errorMessage)
      });
      allResults.push(rec);
      samples.push({
        status: "error",
        latencyMs: rec.latency_ms,
        latencySource: rec.latency_source,
        inputTokens: rec.input_tokens,
        outputTokens: rec.output_tokens,
        totalTokens: rec.total_tokens,
        usageAvailable: rec.usage_available,
        estimatedCostInr: rec.estimated_cost_inr,
        costSource: rec.cost_source,
        provider: rec.provider
      });
    };

    for (const tc of cases) {
      let renderedMessages;
      try {
        renderedMessages = renderPromptMessages({
          systemTemplate: combo.version.system_template,
          userTemplate: combo.version.user_template,
          variableSchema: combo.version.variable_schema,
          variables: tc.variables
        }).messages;
      } catch (err) {
        const code = err instanceof PromptRenderError ? err.code : "prompt_render_failed";
        await pushError(tc.id, code, err instanceof Error ? err.message : "Render failed.");
        continue;
      }

      const chatParsed = ChatCompletionRequestSchema.safeParse({
        model: combo.model,
        messages: renderedMessages,
        stream: false,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxCompletionTokens !== undefined ? { max_completion_tokens: maxCompletionTokens } : {}),
        ...(tc.rule === "json_schema" && tc.expected_schema
          ? { response_format: { type: "json_schema", json_schema: { name: "eval_output", schema: tc.expected_schema } } }
          : {})
      });
      if (!chatParsed.success) {
        await pushError(tc.id, "schema_validation_failed", chatParsed.error.issues[0]?.message ?? "Invalid eval chat payload.");
        continue;
      }

      if (mode === "live") {
        const evalReqId = `${baseRequestId.slice(0, 96)}:ev:${combo.key}:${tc.case_key}`.slice(0, 128);
        let liveOut: LiveEvalChatResult;
        try {
          liveOut = await executeLiveEval({ env, authHeader, requestId: evalReqId, body: chatParsed.data });
        } catch (err) {
          await pushError(
            tc.id,
            "live_eval_exception",
            err instanceof Error ? err.message : "Live evaluation execution failed.",
            { provider: defaultProvider, latencySource: "measured", costSource: "unavailable" }
          );
          continue;
        }
        if (!liveOut.ok || liveOut.outputText === null) {
          await pushError(tc.id, liveOut.errorCode ?? "provider_error", liveOut.errorMessage ?? "Live eval generation failed.", {
            provider: liveOut.provider ?? defaultProvider,
            latencyMs: liveOut.latencyMs,
            latencySource: "measured",
            inputTokens: liveOut.inputTokens,
            outputTokens: liveOut.outputTokens,
            totalTokens: liveOut.totalTokens,
            usageAvailable: liveOut.usageAvailable,
            estimatedCostInr: liveOut.estimatedCostInr,
            costSource: liveOut.costSource
          });
          continue;
        }
        const score = scoreEvaluationOutput({
          rule: tc.rule,
          outputText: liveOut.outputText,
          expectedOutput: tc.expected_output,
          expectedSchema: tc.expected_schema
        });
        const status = score.passed ? "passed" : "failed";
        const rec = await evalRepo.recordResult({
          teamId,
          runId: run.id,
          datasetId,
          caseId: tc.id,
          combinationKey: combo.key,
          promptVersionId: combo.version.id,
          promptVersion: combo.version.version,
          provider: liveOut.provider ?? defaultProvider,
          model: combo.model,
          executionMode: "live",
          status,
          outputText: redactTextPii(liveOut.outputText).text.slice(0, 16_384),
          latencyMs: liveOut.latencyMs,
          latencySource: "measured",
          inputTokens: liveOut.inputTokens,
          outputTokens: liveOut.outputTokens,
          totalTokens: liveOut.totalTokens,
          usageAvailable: liveOut.usageAvailable,
          estimatedCostInr: liveOut.estimatedCostInr,
          costSource: liveOut.costSource,
          failureReason: score.failureReason
        });
        allResults.push(rec);
        samples.push({
          status,
          latencyMs: rec.latency_ms,
          latencySource: "measured",
          inputTokens: rec.input_tokens,
          outputTokens: rec.output_tokens,
          totalTokens: rec.total_tokens,
          usageAvailable: rec.usage_available,
          estimatedCostInr: rec.estimated_cost_inr,
          costSource: rec.cost_source,
          provider: rec.provider
        });
        continue;
      }

      // Mock mode: enforces M5/M5.1 guardrails locally without touching network or authoritative billing.
      let sanitized: ChatCompletionRequest;
      let blocked = false;
      try {
        sanitized = redactRequestPii(chatParsed.data).sanitizedRequest;
        blocked = hasBlockedTopic(sanitized, teamPolicy.blockedTopics);
      } catch (err) {
        const code = err instanceof UnsafeGuardrailPayloadError ? err.code : "guardrail_error";
        await pushError(tc.id, code, "Evaluation input rejected by security guardrails.");
        continue;
      }
      if (blocked) {
        await pushError(tc.id, "blocked_topic", "Request blocked by team content policy.");
        continue;
      }

      try {
        const mockOut = await mockRunner({
          combinationKey: combo.key,
          promptVersion: combo.version.version,
          model: combo.model,
          request: sanitized,
          caseKey: tc.case_key
        });
        if (mockOut.errorCode) {
          await pushError(tc.id, mockOut.errorCode, mockOut.errorMessage ?? "Mock provider failed.", {
            provider: mockOut.provider,
            latencyMs: mockOut.latencyMs,
            latencySource: "simulated",
            costSource: "mock"
          });
          continue;
        }
        const score = scoreEvaluationOutput({
          rule: tc.rule,
          outputText: mockOut.outputText,
          expectedOutput: tc.expected_output,
          expectedSchema: tc.expected_schema
        });
        const hasTokens =
          mockOut.inputTokens !== undefined &&
          mockOut.outputTokens !== undefined &&
          mockOut.totalTokens !== undefined;
        const status = score.passed ? "passed" : "failed";
        const rec = await evalRepo.recordResult({
          teamId,
          runId: run.id,
          datasetId,
          caseId: tc.id,
          combinationKey: combo.key,
          promptVersionId: combo.version.id,
          promptVersion: combo.version.version,
          provider: mockOut.provider,
          model: combo.model,
          executionMode: "mock",
          status,
          outputText: redactTextPii(mockOut.outputText).text.slice(0, 16_384),
          latencyMs: mockOut.latencyMs,
          latencySource: "simulated",
          inputTokens: hasTokens ? mockOut.inputTokens! : null,
          outputTokens: hasTokens ? mockOut.outputTokens! : null,
          totalTokens: hasTokens ? mockOut.totalTokens! : null,
          usageAvailable: hasTokens,
          estimatedCostInr: null,
          costSource: "mock",
          failureReason: score.failureReason
        });
        allResults.push(rec);
        samples.push({
          status,
          latencyMs: rec.latency_ms,
          latencySource: "simulated",
          inputTokens: rec.input_tokens,
          outputTokens: rec.output_tokens,
          totalTokens: rec.total_tokens,
          usageAvailable: rec.usage_available,
          estimatedCostInr: null,
          costSource: "mock",
          provider: rec.provider
        });
      } catch (err) {
        await pushError(tc.id, "mock_provider_error", err instanceof Error ? err.message : "Mock runner failed.");
      }
    }

    summaries.push(
      computeCombinationSummary({
        combinationKey: combo.key,
        promptVersion: combo.version.version,
        model: combo.model,
        provider: defaultProvider,
        executionMode: mode,
        samples
      })
    );
  }

  const completedRun = await evalRepo.completeRun({
    teamId,
    runId: run.id,
    status: "completed",
    summary: { combinations: summaries }
  });
  finalized = true;
  return { run: completedRun, results: allResults };
  } catch (err) {
    const errorCode = "eval_run_failed";
    const errorMessage = sanitizeErr(
      err instanceof Error ? err.message : "Evaluation run failed unexpectedly."
    );
    if (!finalized) {
      try {
        await evalRepo.completeRun({
          teamId,
          runId: run.id,
          status: "failed",
          summary: {
            combinations: summaries,
            error_code: errorCode,
            error_message: errorMessage
          }
        });
        finalized = true;
      } catch {
        // Do not mask the primary failure if marking the run failed also encounters a DB error.
      }
    }
    throw new EvalRunExecutionError(run.id, finalized, errorCode, errorMessage);
  }
}
