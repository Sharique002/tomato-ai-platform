import type { GatewayEnvironment } from "@tomato-ai/contracts";
import type { WorkersAiBinding } from "@tomato-ai/providers";

export interface HyperdriveLikeBinding {
  connectionString: string;
}

export interface GatewayBindings {
  ENVIRONMENT?: string;
  SERVICE_VERSION?: string;
  ENABLE_EVAL_ENDPOINTS?: string;
  EVAL_TEAM_RPM_LIMIT?: string;
  HYPERDRIVE?: HyperdriveLikeBinding;
  DATABASE_URL?: string;
  GROQ_API_KEY?: string;
  GROQ_BASE_URL?: string;
  GROQ_MODEL?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_AI_BASE_URL?: string;
  CLOUDFLARE_WORKERS_AI_MODEL?: string;
  PROVIDER_TIMEOUT_MS?: string;
  RETRY_MAX_ATTEMPTS?: string;
  CIRCUIT_BREAKER_THRESHOLD?: string;
  CIRCUIT_BREAKER_COOLDOWN_MS?: string;
  PROVIDER_COST_PROFILES_JSON?: string;
  USD_TO_INR_RATE?: string;
  ENFORCE_INR_BUDGET?: string;
  SEMANTIC_CACHE_ENABLED?: string;
  SEMANTIC_CACHE_SIMILARITY_THRESHOLD?: string;
  SEMANTIC_CACHE_TTL_SECONDS?: string;
  ENABLE_LIVE_EVAL_RUNS?: string;
  TOMATO_ADMIN_API_KEY?: string;
  AI?: WorkersAiBinding;
}

export interface GatewayAppVariables {
  requestId: string;
}

export interface GatewayHonoEnv {
  Bindings: GatewayBindings;
  Variables: GatewayAppVariables;
}

export function resolveGatewayEnvironment(
  raw: string | undefined
): GatewayEnvironment {
  if (
    raw === "development" ||
    raw === "staging" ||
    raw === "production" ||
    raw === "test"
  ) {
    return raw;
  }
  return "development";
}

export function isEvalEndpointsEnabled(raw: string | undefined): boolean {
  return raw === "true";
}

export function resolveBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
    return parsed;
  }
  return fallback;
}

export function resolveTimeoutMs(raw: string | undefined): number {
  return resolveBoundedInt(raw, 30_000, 1, 120_000);
}

export function resolveDatabaseConnectionString(
  env: GatewayBindings
): string | null {
  return env.HYPERDRIVE?.connectionString || env.DATABASE_URL || null;
}
