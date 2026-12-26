import type { ProviderId, RoutingPolicy, TeamPolicy } from "@tomato-ai/contracts";
import {
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  GROQ_DEFAULT_MODEL
} from "@tomato-ai/providers";

export interface ResolvedProviderModel {
  readonly provider: ProviderId;
  readonly model: string;
  readonly requestedModel: string;
  readonly resolvedBy: "explicit" | "team_policy";
  readonly routingPolicy?: RoutingPolicy;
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
 * Resolves a requested model using explicit provider/model rules first, and
 * falls back deterministically to the authenticated team's stored routing
 * policy/default provider for `"auto"` or any unrecognized model name.
 *
 * Does NOT invent price, latency, or quality measurements (prepared for M2).
 */
export function resolveModelForTeam(
  requestedModel: string,
  teamPolicy: Pick<TeamPolicy, "routingPolicy" | "defaultProvider">,
  options: ModelResolutionOptions = {}
): ResolvedProviderModel | null {
  const trimmed = requestedModel.trim();
  if (!trimmed) {
    return null;
  }

  // Reject malformed explicit provider prefixes like "groq/" or "cloudflare-workers-ai/".
  if (trimmed === "groq/" || trimmed === "cloudflare-workers-ai/") {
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
  const model = provider === "groq" ? groqDefault : cfDefault;

  return {
    provider,
    model,
    requestedModel,
    resolvedBy: "team_policy",
    routingPolicy: teamPolicy.routingPolicy
  };
}
