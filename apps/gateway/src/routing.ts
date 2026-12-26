import type {
  ChatCompletionRequest,
  ProviderId,
  RoutingPolicy,
  TeamPolicy
} from "@tomato-ai/contracts";
import {
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  GROQ_DEFAULT_MODEL,
  rankPolicyCandidates,
  type ProviderLatencyTracker,
  type ProviderModelCandidate,
  type RoutingDecision,
  type RoutingEngineConfig
} from "@tomato-ai/providers";

export interface ResolvedProviderModel {
  readonly provider: ProviderId;
  readonly model: string;
  readonly requestedModel: string;
  readonly resolvedBy: "explicit" | "team_policy";
  readonly routingPolicy?: RoutingPolicy;
}

export interface CandidateRoutingPlan {
  readonly mode: "explicit" | "team_policy";
  readonly routingPolicy?: RoutingPolicy;
  readonly candidates: ProviderModelCandidate[];
  readonly decision?: RoutingDecision;
}

export interface ModelResolutionOptions {
  groqDefaultModel?: string;
  cloudflareDefaultModel?: string;
}

/**
 * Deterministic explicit provider/model resolution (Phase 02A behavior preserved).
 */
export function resolveProviderAndModel(
  requestedModel: string,
  options: ModelResolutionOptions = {}
): ResolvedProviderModel | null {
  const trimmed = requestedModel.trim();
  if (!trimmed) {
    return null;
  }

  const groqDefault = options.groqDefaultModel ?? GROQ_DEFAULT_MODEL;
  const cfDefault =
    options.cloudflareDefaultModel ?? CLOUDFLARE_DEFAULT_CHAT_MODEL;

  if (trimmed.startsWith("groq/")) {
    const model = trimmed.slice("groq/".length).trim();
    if (!model) {
      return null;
    }
    return { provider: "groq", model, requestedModel, resolvedBy: "explicit" };
  }

  if (trimmed.startsWith("cloudflare-workers-ai/")) {
    const model = trimmed.slice("cloudflare-workers-ai/".length).trim();
    if (!model) {
      return null;
    }
    return {
      provider: "cloudflare-workers-ai",
      model,
      requestedModel,
      resolvedBy: "explicit"
    };
  }

  if (trimmed === groqDefault || trimmed === GROQ_DEFAULT_MODEL) {
    return {
      provider: "groq",
      model: trimmed,
      requestedModel,
      resolvedBy: "explicit"
    };
  }

  if (
    trimmed === cfDefault ||
    trimmed === CLOUDFLARE_DEFAULT_CHAT_MODEL ||
    trimmed.startsWith("@cf/")
  ) {
    return {
      provider: "cloudflare-workers-ai",
      model: trimmed,
      requestedModel,
      resolvedBy: "explicit"
    };
  }

  return null;
}

/**
 * Single-provider compatibility wrapper preserved from Phase 02B.
 */
export function resolveModelForTeam(
  requestedModel: string,
  teamPolicy: Pick<TeamPolicy, "routingPolicy" | "defaultProvider">,
  options: ModelResolutionOptions = {}
): ResolvedProviderModel | null {
  const trimmed = requestedModel.trim();
  if (!trimmed || trimmed === "groq/" || trimmed === "cloudflare-workers-ai/") {
    return null;
  }

  const explicit = resolveProviderAndModel(trimmed, options);
  if (explicit) {
    return explicit;
  }

  const groqDefault = options.groqDefaultModel ?? GROQ_DEFAULT_MODEL;
  const cfDefault =
    options.cloudflareDefaultModel ?? CLOUDFLARE_DEFAULT_CHAT_MODEL;
  const provider = teamPolicy.defaultProvider;

  return {
    provider,
    model: provider === "groq" ? groqDefault : cfDefault,
    requestedModel,
    resolvedBy: "team_policy",
    routingPolicy: teamPolicy.routingPolicy
  };
}

/**
 * Builds the ordered candidate list for Phase 03 M2 routing & fallback:
 * - Explicit model selections keep single-candidate semantics (no silent model switch).
 * - `"auto"` and unrecognized aliases rank all eligible providers using the
 *   authenticated team's stored `routingPolicy` (`cheapest`, `fastest`,
 *   `best_quality`, `balanced`).
 */
export function buildCandidatePlan(params: {
  request: ChatCompletionRequest;
  teamPolicy: Pick<TeamPolicy, "routingPolicy" | "defaultProvider">;
  options?: ModelResolutionOptions;
  latencyTracker?: ProviderLatencyTracker;
  routingConfig?: RoutingEngineConfig;
}): CandidateRoutingPlan | null {
  const { request, teamPolicy, options = {}, latencyTracker, routingConfig } = params;
  const trimmed = request.model.trim();
  if (!trimmed || trimmed === "groq/" || trimmed === "cloudflare-workers-ai/") {
    return null;
  }

  const explicit = resolveProviderAndModel(trimmed, options);
  if (explicit) {
    return {
      mode: "explicit",
      candidates: [{ provider: explicit.provider, model: explicit.model }]
    };
  }

  const groqDefault = options.groqDefaultModel ?? GROQ_DEFAULT_MODEL;
  const cfDefault =
    options.cloudflareDefaultModel ?? CLOUDFLARE_DEFAULT_CHAT_MODEL;

  const available: ProviderModelCandidate[] = [
    { provider: "groq", model: groqDefault },
    { provider: "cloudflare-workers-ai", model: cfDefault }
  ];

  const decision = rankPolicyCandidates({
    policy: teamPolicy.routingPolicy,
    defaultProvider: teamPolicy.defaultProvider,
    available,
    request,
    latencyTracker,
    config: routingConfig
  });

  return {
    mode: "team_policy",
    routingPolicy: teamPolicy.routingPolicy,
    candidates: decision.candidates,
    decision
  };
}
