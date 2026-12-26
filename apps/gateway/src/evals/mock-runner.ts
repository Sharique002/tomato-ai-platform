import type {
  ChatCompletionRequest,
  EvalCombinationKey,
  ProviderId
} from "@tomato-ai/contracts";
import { resolveProviderAndModel } from "../routing";

export interface EvalMockGenerationInput {
  readonly combinationKey: EvalCombinationKey;
  readonly promptVersion: number;
  readonly model: string;
  readonly request: ChatCompletionRequest;
  readonly caseKey: string;
}

export interface EvalMockGenerationOutput {
  readonly outputText: string;
  readonly latencyMs: number;
  readonly provider: ProviderId;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type EvalMockRunner = (
  input: EvalMockGenerationInput
) => Promise<EvalMockGenerationOutput>;

/**
 * Built-in deterministic mock evaluator (zero network calls, zero quota spent).
 * Tests may inject a custom `evalMockRunner` for rule/error/metric scenarios.
 */
export const defaultEvalMockRunner: EvalMockRunner = async (input) => {
  const resolved = resolveProviderAndModel(input.model);
  const provider: ProviderId = resolved?.provider ?? "groq";
  const lastUser =
    [...input.request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const inputTokens = Math.max(1, Math.ceil(lastUser.length / 4) + 4);
  const outputText = `[mock:${input.combinationKey}:v${input.promptVersion}:${provider}] ${lastUser.slice(0, 120)}`;
  const outputTokens = Math.max(1, Math.ceil(outputText.length / 4));
  const simulatedBase =
    provider === "groq" ? 120 : 180;
  return {
    outputText,
    latencyMs: simulatedBase + input.promptVersion * 10,
    provider,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens
  };
};
