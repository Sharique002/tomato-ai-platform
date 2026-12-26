import type { ProviderId } from "@tomato-ai/contracts";
import {
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  GROQ_DEFAULT_MODEL
} from "@tomato-ai/providers";

export interface ResolvedProviderModel {
  readonly provider: ProviderId;
  readonly model: string;
  readonly requestedModel: string;
}

export interface ModelResolutionOptions {
  groqDefaultModel?: string;
  cloudflareDefaultModel?: string;
}

/**
 * Deterministic provider/model resolution for Phase 02A.
 * Does NOT perform dynamic routing, load balancing, or fallback.
 *
 * Supported model formats:
 * - `groq/<model>` -> provider `groq`, upstream model `<model>`
 * - `cloudflare-workers-ai/<model>` -> provider `cloudflare-workers-ai`, upstream model `<model>`
 * - `openai/gpt-oss-20b` (or configured GROQ_MODEL) -> provider `groq`
 * - `@cf/...` (including `@cf/zai-org/glm-4.7-flash`) -> provider `cloudflare-workers-ai`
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
    return { provider: "groq", model, requestedModel };
  }

  if (trimmed.startsWith("cloudflare-workers-ai/")) {
    const model = trimmed.slice("cloudflare-workers-ai/".length).trim();
    if (!model) {
      return null;
    }
    return { provider: "cloudflare-workers-ai", model, requestedModel };
  }

  if (trimmed === groqDefault || trimmed === GROQ_DEFAULT_MODEL) {
    return { provider: "groq", model: trimmed, requestedModel };
  }

  if (
    trimmed === cfDefault ||
    trimmed === CLOUDFLARE_DEFAULT_CHAT_MODEL ||
    trimmed.startsWith("@cf/")
  ) {
    return {
      provider: "cloudflare-workers-ai",
      model: trimmed,
      requestedModel
    };
  }

  return null;
}
