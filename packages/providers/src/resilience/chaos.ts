import { SUPPORTED_PROVIDER_IDS, type ProviderId } from "@tomato-ai/contracts";
import { ProviderAdapterError } from "../errors";

export const CHAOS_HEADER_NAME = "x-tomato-chaos";

export type ChaosDirective =
  | { readonly active: false }
  | { readonly active: true; readonly failProvider: ProviderId }
  | { readonly active: false; readonly invalidReason: string };

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_PROVIDER_IDS);

/**
 * Parses `X-Tomato-Chaos: fail-provider=<provider-name>`.
 * Accepted provider names must match `GET /api/eval/providers` exactly:
 * `"groq"` or `"cloudflare-workers-ai"`.
 */
export function parseChaosHeader(rawHeader: string | undefined): ChaosDirective {
  if (rawHeader === undefined) {
    return { active: false };
  }

  const trimmed = rawHeader.trim();
  if (!trimmed) {
    return {
      active: false,
      invalidReason:
        "X-Tomato-Chaos header cannot be empty. Expected: fail-provider=<groq|cloudflare-workers-ai>."
    };
  }

  const match = /^fail-provider=(.+)$/.exec(trimmed);
  if (!match || !match[1]) {
    return {
      active: false,
      invalidReason:
        "Unsupported X-Tomato-Chaos directive. Expected: fail-provider=<groq|cloudflare-workers-ai>."
    };
  }

  const provider = match[1].trim();
  if (!SUPPORTED_SET.has(provider)) {
    return {
      active: false,
      invalidReason: `Invalid chaos provider "${provider}". Allowed values: ${SUPPORTED_PROVIDER_IDS.join(", ")}.`
    };
  }

  return {
    active: true,
    failProvider: provider as ProviderId
  };
}

export function createChaosInjectedError(provider: ProviderId): ProviderAdapterError {
  return new ProviderAdapterError(
    provider,
    `Chaos failure injected for provider "${provider}" for this request only.`,
    "chaos_injected_failure",
    503,
    false,
    { errorType: "provider_error" }
  );
}
