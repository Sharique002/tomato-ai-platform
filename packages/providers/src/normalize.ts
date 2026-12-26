import {
  ChatCompletionResponseSchema,
  type AssistantToolCall,
  type ChatCompletionChoice,
  type ChatCompletionResponse,
  type FinishReason,
  type ProviderId,
  type ProviderMeteringMetadata,
  type TokenUsage
} from "@tomato-ai/contracts";
import { ProviderAdapterError } from "./errors";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function parseNumericHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export interface ExtractedUsageAndMetering {
  usage?: TokenUsage;
  metering?: ProviderMeteringMetadata;
}

/**
 * Splits standard OpenAI token usage from provider-specific metering fields
 * (such as Cloudflare Workers AI Neurons). Never fabricates missing token counts.
 */
export function extractUsageAndMetering(
  rawUsage: unknown,
  rawRoot?: Record<string, unknown>,
  headers?: Headers
): ExtractedUsageAndMetering {
  let usage: TokenUsage | undefined;
  let neurons: number | undefined;
  let rawUsageRecord: Record<string, unknown> | undefined;

  if (isRecord(rawUsage)) {
    rawUsageRecord = { ...rawUsage };

    const promptTokens = asNonNegativeInt(rawUsage.prompt_tokens);
    const completionTokens = asNonNegativeInt(rawUsage.completion_tokens);
    const rawTotalTokens = asNonNegativeInt(rawUsage.total_tokens);
    const totalTokens =
      rawTotalTokens ??
      (promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined);

    if (
      promptTokens !== undefined &&
      completionTokens !== undefined &&
      totalTokens !== undefined
    ) {
      usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens
      };
      if (isRecord(rawUsage.prompt_tokens_details)) {
        usage.prompt_tokens_details = rawUsage.prompt_tokens_details;
      }
      if (isRecord(rawUsage.completion_tokens_details)) {
        usage.completion_tokens_details = rawUsage.completion_tokens_details;
      }
    }

    neurons =
      asNonNegativeNumber(rawUsage.neurons) ??
      asNonNegativeNumber(rawUsage.neuron_count);
  }

  if (neurons === undefined && rawRoot) {
    neurons =
      asNonNegativeNumber(rawRoot.neurons) ??
      asNonNegativeNumber(rawRoot.neuron_count);
  }

  if (neurons === undefined && headers) {
    neurons =
      parseNumericHeader(headers, "cf-ai-neurons") ??
      parseNumericHeader(headers, "x-neurons");
  }

  let metering: ProviderMeteringMetadata | undefined;
  if (neurons !== undefined || rawUsageRecord !== undefined) {
    metering = {};
    if (neurons !== undefined) {
      metering.neurons = neurons;
    }
    if (rawUsageRecord !== undefined) {
      metering.rawUsage = rawUsageRecord;
    }
  }

  return { usage, metering };
}

function normalizeFinishReason(value: unknown): FinishReason | null {
  if (
    value === "stop" ||
    value === "length" ||
    value === "tool_calls" ||
    value === "content_filter"
  ) {
    return value;
  }
  if (value === "function_call") {
    return "tool_calls";
  }
  return null;
}

function normalizeToolCalls(
  rawToolCalls: unknown
): AssistantToolCall[] | undefined {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
    return undefined;
  }

  const normalized: AssistantToolCall[] = [];
  for (let idx = 0; idx < rawToolCalls.length; idx++) {
    const item = rawToolCalls[idx];
    if (!isRecord(item)) {
      continue;
    }
    const fn = item.function;
    if (!isRecord(fn) || typeof fn.name !== "string" || fn.name.length === 0) {
      continue;
    }
    const args =
      typeof fn.arguments === "string"
        ? fn.arguments
        : fn.arguments !== undefined
          ? JSON.stringify(fn.arguments)
          : "{}";
    const id =
      typeof item.id === "string" && item.id.length > 0
        ? item.id
        : `call_${idx}`;

    normalized.push({
      id,
      type: "function",
      function: {
        name: fn.name,
        arguments: args
      }
    });
  }

  return normalized.length > 0 ? normalized : undefined;
}

export interface NormalizedCompletionResult {
  response: ChatCompletionResponse;
  metering?: ProviderMeteringMetadata;
  reasoningPresent: boolean;
  reasoningOnly: boolean;
}

export function normalizeChatCompletionResponse(
  provider: ProviderId,
  rawPayload: unknown,
  fallbackModel: string,
  headers?: Headers
): NormalizedCompletionResult {
  if (!isRecord(rawPayload)) {
    throw new ProviderAdapterError(
      provider,
      "Upstream provider returned a non-object JSON payload.",
      "invalid_provider_response",
      502,
      false
    );
  }

  const rawChoices = rawPayload.choices;
  if (!Array.isArray(rawChoices) || rawChoices.length === 0) {
    throw new ProviderAdapterError(
      provider,
      "Upstream provider response did not include any choices.",
      "invalid_provider_response",
      502,
      false
    );
  }

  let reasoningPresent = false;
  let allReasoningOnly = true;

  const choices: ChatCompletionChoice[] = rawChoices.map((rawChoice, idx) => {
    if (!isRecord(rawChoice)) {
      throw new ProviderAdapterError(
        provider,
        `Upstream provider choice at index ${idx} is invalid.`,
        "invalid_provider_response",
        502,
        false
      );
    }

    const rawMessage = isRecord(rawChoice.message) ? rawChoice.message : {};
    const content =
      typeof rawMessage.content === "string" ? rawMessage.content : null;
    const toolCalls = normalizeToolCalls(rawMessage.tool_calls);
    const hasReasoning =
      (typeof rawMessage.reasoning === "string" &&
        rawMessage.reasoning.length > 0) ||
      (typeof rawMessage.reasoning_content === "string" &&
        rawMessage.reasoning_content.length > 0);

    if (hasReasoning) {
      reasoningPresent = true;
    }

    const hasVisibleContent =
      (typeof content === "string" && content.length > 0) ||
      (toolCalls !== undefined && toolCalls.length > 0);

    if (!hasReasoning || hasVisibleContent) {
      allReasoningOnly = false;
    }

    const message: ChatCompletionChoice["message"] = {
      role: "assistant",
      content
    };
    if (toolCalls) {
      message.tool_calls = toolCalls;
    }
    if (typeof rawMessage.refusal === "string" || rawMessage.refusal === null) {
      message.refusal = rawMessage.refusal;
    }

    return {
      index: asNonNegativeInt(rawChoice.index) ?? idx,
      message,
      finish_reason: normalizeFinishReason(rawChoice.finish_reason)
    };
  });

  const { usage, metering } = extractUsageAndMetering(
    rawPayload.usage,
    rawPayload,
    headers
  );

  const responseCandidate: Record<string, unknown> = {
    id:
      typeof rawPayload.id === "string" && rawPayload.id.length > 0
        ? rawPayload.id
        : `chatcmpl_${crypto.randomUUID()}`,
    object: "chat.completion",
    created: asNonNegativeInt(rawPayload.created) ?? Math.floor(Date.now() / 1000),
    model:
      typeof rawPayload.model === "string" && rawPayload.model.length > 0
        ? rawPayload.model
        : fallbackModel,
    choices
  };

  if (usage) {
    responseCandidate.usage = usage;
  }

  const parsed = ChatCompletionResponseSchema.safeParse(responseCandidate);
  if (!parsed.success) {
    throw new ProviderAdapterError(
      provider,
      "Normalized upstream response failed OpenAI schema validation.",
      "invalid_provider_response",
      502,
      false
    );
  }

  return {
    response: parsed.data,
    metering,
    reasoningPresent,
    reasoningOnly: reasoningPresent && allReasoningOnly
  };
}
