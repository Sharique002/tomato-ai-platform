import { z } from "zod";
import {
  ProviderCostProfileSchema,
  SUPPORTED_PROVIDER_IDS,
  resolveMaxCompletionTokens,
  type ChatCompletionRequest,
  type ProviderId,
  type RoutingPolicy
} from "@tomato-ai/contracts";
import type { ProviderLatencyTracker } from "./latency-tracker";

export interface ProviderModelCandidate {
  readonly provider: ProviderId;
  readonly model: string;
}

/**
 * Configurable cost profile metadata kept separate from real provider billing.
 * No list prices are invented by default. Supply verified rates with source and
 * lastVerified date when cost-based comparison is desired.
 */
export interface ProviderCostProfile {
  readonly provider: ProviderId;
  readonly model: string;
  readonly inputCostPerMillionUsd: number;
  readonly outputCostPerMillionUsd: number;
  readonly source: string;
  readonly lastVerified: string;
}

/**
 * Provisional configured quality ranking (higher score = higher provisional rank).
 * Distinct from measured M6 evaluation results — do not treat as benchmark data.
 */
export interface ProviderQualityProfile {
  readonly provider: ProviderId;
  readonly rank: number;
  readonly source: "provisional_configured_ranking";
  readonly note: string;
}

export interface BalancedWeights {
  readonly cost: number;
  readonly latency: number;
  readonly quality: number;
}

export const DEFAULT_BALANCED_WEIGHTS: Readonly<BalancedWeights> = Object.freeze({
  cost: 0.35,
  latency: 0.35,
  quality: 0.3
});

export const DEFAULT_MISSING_COST_ORDER: readonly ProviderId[] = Object.freeze([
  "groq",
  "cloudflare-workers-ai"
]);

export const DEFAULT_FASTEST_COLD_START_ORDER: readonly ProviderId[] = Object.freeze([
  "groq",
  "cloudflare-workers-ai"
]);

/**
 * Provisional initial quality ranking until M6 prompt evaluation data is available.
 * Explicitly NOT benchmark results.
 */
export const DEFAULT_PROVISIONAL_QUALITY_PROFILES: readonly ProviderQualityProfile[] =
  Object.freeze([
    {
      provider: "groq",
      rank: 2,
      source: "provisional_configured_ranking",
      note: "Provisional initial ranking pending M6 evaluation dataset results."
    },
    {
      provider: "cloudflare-workers-ai",
      rank: 1,
      source: "provisional_configured_ranking",
      note: "Provisional initial ranking pending M6 evaluation dataset results."
    }
  ]);

export const DEFAULT_ESTIMATED_OUTPUT_TOKENS = 1024;
export const MAX_ESTIMATED_INPUT_TOKENS = 128_000;
export const MAX_ESTIMATED_OUTPUT_TOKENS = 32_768;

const utf8Encoder = new TextEncoder();

export interface EstimatedRequestTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Conservative bounded pre-request heuristic (NOT exact provider tokenization):
 * - Uses UTF-8 byte length (~4 bytes/token) plus per-message chat framing overhead.
 * - Defaults omitted completion limit to 1024 tokens to reduce under-reservation.
 * - Clamps estimates to safe upper bounds to avoid runaway integer overflow.
 */
export function estimateRequestTokens(
  request: Pick<ChatCompletionRequest, "messages" | "tools" | "max_completion_tokens" | "max_tokens">
): EstimatedRequestTokens {
  let bytes = 0;
  for (const message of request.messages) {
    if (typeof message.content === "string") {
      bytes += utf8Encoder.encode(message.content).length;
    }
    if ("tool_calls" in message && Array.isArray(message.tool_calls)) {
      bytes += utf8Encoder.encode(JSON.stringify(message.tool_calls)).length;
    }
  }
  if (request.tools) {
    bytes += utf8Encoder.encode(JSON.stringify(request.tools)).length;
  }

  const framingOverhead = request.messages.length * 4 + 3;
  const rawInput = Math.max(1, Math.ceil(bytes / 4) + framingOverhead);
  const requestedOutput =
    resolveMaxCompletionTokens(request) ?? DEFAULT_ESTIMATED_OUTPUT_TOKENS;

  return {
    inputTokens: Math.min(rawInput, MAX_ESTIMATED_INPUT_TOKENS),
    outputTokens: Math.min(Math.max(1, requestedOutput), MAX_ESTIMATED_OUTPUT_TOKENS)
  };
}

export function estimateCandidateCostUsd(
  profile: ProviderCostProfile,
  tokens: EstimatedRequestTokens
): number {
  return (
    (tokens.inputTokens * profile.inputCostPerMillionUsd +
      tokens.outputTokens * profile.outputCostPerMillionUsd) /
    1_000_000
  );
}

export interface RoutingEngineConfig {
  readonly costProfiles?: readonly ProviderCostProfile[];
  readonly missingCostOrder?: readonly ProviderId[];
  readonly fastestColdStartOrder?: readonly ProviderId[];
  readonly qualityProfiles?: readonly ProviderQualityProfile[];
  readonly balancedWeights?: BalancedWeights;
}

export interface RoutingDecision {
  readonly policy: RoutingPolicy;
  readonly candidates: ProviderModelCandidate[];
  readonly reason: string;
  readonly costEstimateUsed: boolean;
  readonly latencyEstimateUsed: boolean;
}

function orderIndex(order: readonly ProviderId[], provider: ProviderId): number {
  const idx = order.indexOf(provider);
  return idx === -1 ? order.length + SUPPORTED_PROVIDER_IDS.indexOf(provider) : idx;
}

function tieBreakCompare(
  a: ProviderId,
  b: ProviderId,
  defaultProvider: ProviderId,
  fallbackOrder: readonly ProviderId[]
): number {
  if (a === defaultProvider && b !== defaultProvider) {
    return -1;
  }
  if (b === defaultProvider && a !== defaultProvider) {
    return 1;
  }
  return orderIndex(fallbackOrder, a) - orderIndex(fallbackOrder, b);
}

export function rankPolicyCandidates(params: {
  policy: RoutingPolicy;
  defaultProvider: ProviderId;
  available: readonly ProviderModelCandidate[];
  request: Pick<ChatCompletionRequest, "messages" | "tools" | "max_completion_tokens" | "max_tokens">;
  latencyTracker?: ProviderLatencyTracker;
  config?: RoutingEngineConfig;
}): RoutingDecision {
  const {
    policy,
    defaultProvider,
    available,
    request,
    latencyTracker,
    config = {}
  } = params;

  const missingCostOrder = config.missingCostOrder ?? DEFAULT_MISSING_COST_ORDER;
  const coldStartOrder = config.fastestColdStartOrder ?? DEFAULT_FASTEST_COLD_START_ORDER;
  const qualityProfiles = config.qualityProfiles ?? DEFAULT_PROVISIONAL_QUALITY_PROFILES;
  const weights = config.balancedWeights ?? DEFAULT_BALANCED_WEIGHTS;
  const tokens = estimateRequestTokens(request);

  const findCostProfile = (candidate: ProviderModelCandidate): ProviderCostProfile | undefined =>
    config.costProfiles?.find(
      (p) => p.provider === candidate.provider && p.model === candidate.model
    );

  const findQualityRank = (provider: ProviderId): number =>
    qualityProfiles.find((q) => q.provider === provider)?.rank ?? 0;

  const allHaveCost =
    available.length > 0 && available.every((c) => findCostProfile(c) !== undefined);
  const allHaveLatency =
    available.length > 0 &&
    latencyTracker !== undefined &&
    available.every((c) => latencyTracker.getEstimate(c.provider) !== undefined);

  const candidates = [...available];

  if (policy === "cheapest") {
    if (allHaveCost) {
      candidates.sort((a, b) => {
        const costA = estimateCandidateCostUsd(findCostProfile(a)!, tokens);
        const costB = estimateCandidateCostUsd(findCostProfile(b)!, tokens);
        if (costA !== costB) {
          return costA - costB;
        }
        return tieBreakCompare(a.provider, b.provider, defaultProvider, missingCostOrder);
      });
      return {
        policy,
        candidates,
        reason: "configured_cost_estimate",
        costEstimateUsed: true,
        latencyEstimateUsed: false
      };
    }

    candidates.sort((a, b) =>
      tieBreakCompare(a.provider, b.provider, defaultProvider, missingCostOrder)
    );
    return {
      policy,
      candidates,
      reason: "missing_cost_profile_default_provider_order",
      costEstimateUsed: false,
      latencyEstimateUsed: false
    };
  }

  if (policy === "fastest") {
    if (allHaveLatency && latencyTracker) {
      candidates.sort((a, b) => {
        const latA = latencyTracker.getEstimate(a.provider)!;
        const latB = latencyTracker.getEstimate(b.provider)!;
        if (latA !== latB) {
          return latA - latB;
        }
        return tieBreakCompare(a.provider, b.provider, defaultProvider, coldStartOrder);
      });
      return {
        policy,
        candidates,
        reason: "ewma_observed_latency",
        costEstimateUsed: false,
        latencyEstimateUsed: true
      };
    }

    candidates.sort((a, b) =>
      tieBreakCompare(a.provider, b.provider, defaultProvider, coldStartOrder)
    );
    return {
      policy,
      candidates,
      reason: "cold_start_default_provider_order",
      costEstimateUsed: false,
      latencyEstimateUsed: false
    };
  }

  if (policy === "best_quality") {
    candidates.sort((a, b) => {
      const qA = findQualityRank(a.provider);
      const qB = findQualityRank(b.provider);
      if (qA !== qB) {
        return qB - qA;
      }
      return tieBreakCompare(
        a.provider,
        b.provider,
        defaultProvider,
        DEFAULT_MISSING_COST_ORDER
      );
    });
    return {
      policy,
      candidates,
      reason: "provisional_configured_quality_ranking",
      costEstimateUsed: false,
      latencyEstimateUsed: false
    };
  }

  // balanced: weighted sum of normalized [0,1] scores (higher = better)
  const costs = allHaveCost
    ? candidates.map((c) => estimateCandidateCostUsd(findCostProfile(c)!, tokens))
    : [];
  const minCost = costs.length > 0 ? Math.min(...costs) : 0;

  const latencies =
    allHaveLatency && latencyTracker
      ? candidates.map((c) => Math.max(1, latencyTracker.getEstimate(c.provider)!))
      : [];
  const minLatency = latencies.length > 0 ? Math.min(...latencies) : 0;

  const ranks = candidates.map((c) => findQualityRank(c.provider));
  const maxRank = Math.max(0, ...ranks);
  const allRanksEqual = ranks.every((r) => r === ranks[0]);

  const weightSum = weights.cost + weights.latency + weights.quality || 1;

  const scoreOf = (candidate: ProviderModelCandidate): number => {
    let costScore = 0.5;
    if (allHaveCost) {
      const cost = estimateCandidateCostUsd(findCostProfile(candidate)!, tokens);
      costScore =
        minCost === 0 ? (cost === 0 ? 1 : 1 / (1 + cost)) : minCost / Math.max(cost, 1e-12);
    }

    let latencyScore = 0.5;
    if (allHaveLatency && latencyTracker) {
      const lat = Math.max(1, latencyTracker.getEstimate(candidate.provider)!);
      latencyScore = minLatency / lat;
    }

    const qualityScore =
      allRanksEqual || maxRank === 0 ? 0.5 : findQualityRank(candidate.provider) / maxRank;

    return (
      (weights.cost * costScore +
        weights.latency * latencyScore +
        weights.quality * qualityScore) /
      weightSum
    );
  };

  candidates.sort((a, b) => {
    const scoreA = scoreOf(a);
    const scoreB = scoreOf(b);
    if (Math.abs(scoreA - scoreB) > 1e-9) {
      return scoreB - scoreA;
    }
    return tieBreakCompare(
      a.provider,
      b.provider,
      defaultProvider,
      DEFAULT_MISSING_COST_ORDER
    );
  });

  return {
    policy: "balanced",
    candidates,
    reason: "weighted_balanced_score",
    costEstimateUsed: allHaveCost,
    latencyEstimateUsed: allHaveLatency
  };
}


export const CostProfilesArraySchema = z.array(ProviderCostProfileSchema);

export function parseCostProfilesJson(
  rawJson: string | undefined
):
  | { readonly profiles: ProviderCostProfile[] }
  | { readonly error: string } {
  if (!rawJson || !rawJson.trim()) {
    return { profiles: [] };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    return { error: "PROVIDER_COST_PROFILES_JSON must be valid JSON." };
  }
  const validated = CostProfilesArraySchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      error: `PROVIDER_COST_PROFILES_JSON failed validation: ${validated.error.issues[0]?.message ?? "invalid schema"}.`
    };
  }
  return { profiles: validated.data };
}

export function parseUsdToInrRate(
  rawRate: string | undefined
): { readonly rate: number | undefined } | { readonly error: string } {
  if (!rawRate || !rawRate.trim()) {
    return { rate: undefined };
  }
  const parsed = Number(rawRate.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { error: "USD_TO_INR_RATE must be a positive finite number." };
  }
  return { rate: parsed };
}

export interface EstimatedCostInrResult {
  readonly costUsd: number;
  readonly costInr: string;
  readonly pricingSource: string;
  readonly pricingEffectiveDate: string;
  readonly exchangeRateUsdToInr: string;
}

export function calculateEstimatedCostInr(params: {
  inputTokens: number;
  outputTokens: number;
  profile: ProviderCostProfile;
  usdToInrRate: number;
}): EstimatedCostInrResult {
  const { inputTokens, outputTokens, profile, usdToInrRate } = params;
  const costUsd =
    (Math.max(0, inputTokens) * profile.inputCostPerMillionUsd +
      Math.max(0, outputTokens) * profile.outputCostPerMillionUsd) /
    1_000_000;
  const costInr = (costUsd * usdToInrRate).toFixed(6);
  return {
    costUsd,
    costInr,
    pricingSource: profile.source,
    pricingEffectiveDate: profile.lastVerified,
    exchangeRateUsdToInr: usdToInrRate.toFixed(4)
  };
}
