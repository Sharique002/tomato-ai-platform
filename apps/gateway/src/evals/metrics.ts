import type {
  EvalCombinationKey,
  EvalCombinationSummary,
  EvalExecutionMode,
  EvalRule,
  ProviderId
} from "@tomato-ai/contracts";
import { addInr6, compileResponseJsonSchema } from "../guardrails/json-schema";
import { redactTextPii } from "../guardrails/pii";

export interface RuleScoreResult {
  readonly passed: boolean;
  readonly failureReason: string | null;
}

function normalizeEvalText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Deterministic rule scorer (no LLM-as-judge).
 */
export function scoreEvaluationOutput(params: {
  rule: EvalRule;
  outputText: string;
  expectedOutput: string | null;
  expectedSchema: Record<string, unknown> | null;
}): RuleScoreResult {
  const { rule, outputText, expectedOutput, expectedSchema } = params;

  if (rule === "exact_normalized") {
    const expected = normalizeEvalText(expectedOutput ?? "");
    const actual = normalizeEvalText(outputText);
    return actual === expected
      ? { passed: true, failureReason: null }
      : { passed: false, failureReason: "Output did not match expected normalized text." };
  }

  if (rule === "contains") {
    const expected = normalizeEvalText(expectedOutput ?? "");
    const actual = normalizeEvalText(outputText);
    return actual.includes(expected)
      ? { passed: true, failureReason: null }
      : { passed: false, failureReason: "Output did not contain expected substring." };
  }

  if (rule === "json_schema") {
    if (!expectedSchema) {
      return { passed: false, failureReason: "Missing expected JSON Schema." };
    }
    const compiled = compileResponseJsonSchema("eval_expected", expectedSchema);
    if (!compiled.ok) {
      return { passed: false, failureReason: "Expected JSON Schema is invalid or unsafe." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(outputText);
    } catch {
      return { passed: false, failureReason: "Output was not valid JSON." };
    }
    const validation = compiled.compiled.validator.validate(parsed);
    if (validation.valid) {
      return { passed: true, failureReason: null };
    }
    const first = validation.errors[0];
    const msg = first
      ? redactTextPii(`${first.instanceLocation || "#"}: ${first.error}`).text.slice(0, 200)
      : "Output did not satisfy expected JSON Schema.";
    return { passed: false, failureReason: msg };
  }

  return { passed: false, failureReason: "Unsupported evaluation rule." };
}

/**
 * Nearest-rank deterministic percentile over non-empty sorted numbers.
 */
export function computePercentile(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) {
    return null;
  }
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));
  return sortedAsc[idx]!;
}

export interface CombinationCaseMetricSample {
  readonly status: "passed" | "failed" | "error";
  readonly latencyMs: number | null;
  readonly latencySource: "measured" | "simulated";
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly usageAvailable: boolean;
  readonly estimatedCostInr: string | null;
  readonly costSource: "estimated" | "unavailable" | "mock";
  readonly provider: ProviderId | null;
}

export function computeCombinationSummary(params: {
  combinationKey: EvalCombinationKey;
  promptVersion: number;
  model: string;
  provider: ProviderId | null;
  executionMode: EvalExecutionMode;
  samples: readonly CombinationCaseMetricSample[];
}): EvalCombinationSummary {
  const { combinationKey, promptVersion, model, provider, executionMode, samples } = params;
  const totalCases = samples.length;
  const passedCases = samples.filter((s) => s.status === "passed").length;
  const failedCases = samples.filter((s) => s.status === "failed").length;
  const errorCases = samples.filter((s) => s.status === "error").length;
  const accuracyPct =
    totalCases > 0 ? Math.round((passedCases / totalCases) * 10_000) / 100 : 0;

  const latencies = samples
    .map((s) => s.latencyMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  const avgLatencyMs =
    latencies.length > 0
      ? Math.round((latencies.reduce((sum, v) => sum + v, 0) / latencies.length) * 1000) / 1000
      : null;
  const p50LatencyMs = computePercentile(latencies, 50);
  const p95LatencyMs = computePercentile(latencies, 95);

  const allUsageAvailable =
    totalCases > 0 && samples.every((s) => s.usageAvailable && s.totalTokens !== null);
  const inputTokens = allUsageAvailable
    ? samples.reduce((sum, s) => sum + (s.inputTokens ?? 0), 0)
    : null;
  const outputTokens = allUsageAvailable
    ? samples.reduce((sum, s) => sum + (s.outputTokens ?? 0), 0)
    : null;
  const totalTokens = allUsageAvailable
    ? samples.reduce((sum, s) => sum + (s.totalTokens ?? 0), 0)
    : null;

  let costSource: "estimated" | "unavailable" | "mock" =
    executionMode === "mock" ? "mock" : "unavailable";
  let estimatedCostInr: string | null = null;
  if (executionMode === "live") {
    const allEstimated =
      totalCases > 0 &&
      samples.every((s) => s.costSource === "estimated" && s.estimatedCostInr !== null);
    if (allEstimated) {
      costSource = "estimated";
      estimatedCostInr = samples.reduce(
        (acc, s) => addInr6(acc, s.estimatedCostInr!),
        "0.000000"
      );
    }
  }

  const resolvedProvider =
    provider ?? samples.find((s) => s.provider !== null)?.provider ?? null;

  return {
    combination_key: combinationKey,
    prompt_version: promptVersion,
    model,
    provider: resolvedProvider,
    execution_mode: executionMode,
    latency_source: executionMode === "mock" ? "simulated" : "measured",
    cost_source: costSource,
    total_cases: totalCases,
    passed_cases: passedCases,
    failed_cases: failedCases,
    error_cases: errorCases,
    accuracy_pct: accuracyPct,
    avg_latency_ms: avgLatencyMs,
    p50_latency_ms: p50LatencyMs,
    p95_latency_ms: p95LatencyMs,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    estimated_cost_inr: estimatedCostInr
  };
}
