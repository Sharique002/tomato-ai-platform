import {
  resolveMaxCompletionTokens,
  type ChatCompletionRequest,
  type ChatCompletionResponse
} from "@tomato-ai/contracts";
import { hashApiKey } from "@tomato-ai/db";
import {
  CLOUDFLARE_BGE_SMALL_DIMENSIONS,
  CLOUDFLARE_DEFAULT_EMBEDDING_MODEL
} from "@tomato-ai/providers";
import type { GatewayBindings } from "./env";
import type { CandidateRoutingPlan } from "./routing";

export const SEMANTIC_CACHE_SCHEMA_VERSION = "v1";
export const DEFAULT_CACHE_SIMILARITY_THRESHOLD = 0.92;
export const MIN_SAFE_CACHE_SIMILARITY_THRESHOLD = 0.5;
export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const MAX_CACHE_TTL_SECONDS = 86_400;
export const MAX_CACHEABLE_PROMPT_BYTES = 8_192;

export interface SemanticCacheConfig {
  readonly enabled: boolean;
  readonly similarityThreshold: number;
  readonly ttlSeconds: number;
}

export function parseSemanticCacheConfig(
  env: Pick<
    GatewayBindings,
    | "SEMANTIC_CACHE_ENABLED"
    | "SEMANTIC_CACHE_SIMILARITY_THRESHOLD"
    | "SEMANTIC_CACHE_TTL_SECONDS"
  >
): { readonly config: SemanticCacheConfig } | { readonly error: string } {
  let enabled = true;
  if (env.SEMANTIC_CACHE_ENABLED !== undefined && env.SEMANTIC_CACHE_ENABLED !== "") {
    if (env.SEMANTIC_CACHE_ENABLED === "true") {
      enabled = true;
    } else if (env.SEMANTIC_CACHE_ENABLED === "false") {
      enabled = false;
    } else {
      return {
        error: 'SEMANTIC_CACHE_ENABLED must be "true" or "false".'
      };
    }
  }

  let similarityThreshold = DEFAULT_CACHE_SIMILARITY_THRESHOLD;
  if (
    env.SEMANTIC_CACHE_SIMILARITY_THRESHOLD !== undefined &&
    env.SEMANTIC_CACHE_SIMILARITY_THRESHOLD !== ""
  ) {
    const parsed = Number(env.SEMANTIC_CACHE_SIMILARITY_THRESHOLD);
    if (
      !Number.isFinite(parsed) ||
      parsed < MIN_SAFE_CACHE_SIMILARITY_THRESHOLD ||
      parsed > 1
    ) {
      return {
        error: `SEMANTIC_CACHE_SIMILARITY_THRESHOLD must be a number in [${MIN_SAFE_CACHE_SIMILARITY_THRESHOLD}, 1].`
      };
    }
    similarityThreshold = parsed;
  }

  let ttlSeconds = DEFAULT_CACHE_TTL_SECONDS;
  if (
    env.SEMANTIC_CACHE_TTL_SECONDS !== undefined &&
    env.SEMANTIC_CACHE_TTL_SECONDS !== ""
  ) {
    const parsed = Number(env.SEMANTIC_CACHE_TTL_SECONDS);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_CACHE_TTL_SECONDS
    ) {
      return {
        error: `SEMANTIC_CACHE_TTL_SECONDS must be an integer in [1, ${MAX_CACHE_TTL_SECONDS}].`
      };
    }
    ttlSeconds = parsed;
  }

  return {
    config: {
      enabled,
      similarityThreshold,
      ttlSeconds
    }
  };
}

export type CacheEligibilityResult =
  | { readonly eligible: true; readonly systemPrompt: string; readonly userPrompt: string }
  | { readonly eligible: false; readonly reason: string };

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const AADHAAR_PATTERN = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/;
const PAN_PATTERN = /\b[A-Z]{5}\d{4}[A-Z]\b/;
const PHONE_CANDIDATE_PATTERN = /(?:\+?\d[\d\s\-()]{8,}\d)/g;

const encoder = new TextEncoder();

function containsObviousPii(text: string): boolean {
  if (
    EMAIL_PATTERN.test(text) ||
    AADHAAR_PATTERN.test(text) ||
    PAN_PATTERN.test(text)
  ) {
    return true;
  }
  const phoneMatches = text.match(PHONE_CANDIDATE_PATTERN);
  if (phoneMatches) {
    for (const match of phoneMatches) {
      const digits = match.replace(/\D/g, "");
      if (digits.length >= 10 && digits.length <= 15) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Basic eligibility & privacy check for M4 semantic caching.
 * NOTE: Does NOT replace M5 PII redaction / blocked-topic guardrails.
 */
export function evaluateCacheEligibility(
  request: ChatCompletionRequest
): CacheEligibilityResult {
  if (request.stream) {
    return { eligible: false, reason: "streaming" };
  }
  if (
    request.tools !== undefined ||
    request.tool_choice !== undefined ||
    request.parallel_tool_calls !== undefined
  ) {
    return { eligible: false, reason: "tool_calling" };
  }
  if (request.response_format !== undefined) {
    return { eligible: false, reason: "response_format" };
  }
  if (request.user !== undefined) {
    return { eligible: false, reason: "personalized_request" };
  }

  let systemCount = 0;
  let userCount = 0;
  let systemPrompt = "";
  let userPrompt = "";

  for (const msg of request.messages) {
    if ("name" in msg && msg.name !== undefined) {
      return { eligible: false, reason: "unsupported_message_name" };
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      return { eligible: false, reason: "multi_turn" };
    }
    if (msg.role === "system") {
      systemCount += 1;
      if (systemCount > 1) {
        return { eligible: false, reason: "multiple_system_messages" };
      }
      systemPrompt = msg.content;
    } else if (msg.role === "user") {
      userCount += 1;
      if (userCount > 1) {
        return { eligible: false, reason: "multi_turn" };
      }
      userPrompt = msg.content;
    }
  }

  if (userCount !== 1 || userPrompt.trim().length === 0) {
    return { eligible: false, reason: "unsupported_messages" };
  }

  const combined = `${systemPrompt}\n${userPrompt}`;
  if (encoder.encode(combined).length > MAX_CACHEABLE_PROMPT_BYTES) {
    return { eligible: false, reason: "oversized_prompt" };
  }

  if (containsObviousPii(combined)) {
    return { eligible: false, reason: "obvious_pii_pattern" };
  }

  return {
    eligible: true,
    systemPrompt,
    userPrompt
  };
}

export async function buildCacheKeys(params: {
  request: ChatCompletionRequest;
  plan: CandidateRoutingPlan;
  systemPrompt: string;
  userPrompt: string;
}): Promise<{ contextFingerprint: string; queryHash: string }> {
  const { request, plan, systemPrompt, userPrompt } = params;
  const canonicalContext = {
    cacheSchemaVersion: SEMANTIC_CACHE_SCHEMA_VERSION,
    embeddingModel: CLOUDFLARE_DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions: CLOUDFLARE_BGE_SMALL_DIMENSIONS,
    systemPrompt: systemPrompt.trim(),
    requestedModel: request.model,
    routingMode: plan.mode,
    routingPolicy: plan.routingPolicy ?? null,
    candidates: plan.candidates.map((c) => ({
      provider: c.provider,
      model: c.model
    })),
    temperature: request.temperature ?? null,
    top_p: request.top_p ?? null,
    max_completion_tokens: resolveMaxCompletionTokens(request) ?? null,
    stop: request.stop ?? null
  };

  const contextFingerprint = await hashApiKey(JSON.stringify(canonicalContext));
  const normalizedPrompt = userPrompt.trim().replace(/\s+/g, " ").toLowerCase();
  const queryHash = await hashApiKey(normalizedPrompt);

  return { contextFingerprint, queryHash };
}

export function isCacheableCompletionResponse(
  response: ChatCompletionResponse,
  reasoningOnly: boolean | undefined
): boolean {
  if (reasoningOnly) {
    return false;
  }
  if (!response.choices || response.choices.length === 0) {
    return false;
  }
  for (const choice of response.choices) {
    if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
      return false;
    }
    if (
      typeof choice.message.content !== "string" ||
      choice.message.content.trim().length === 0
    ) {
      return false;
    }
    if (choice.finish_reason !== "stop" && choice.finish_reason !== "length") {
      return false;
    }
  }
  return true;
}
