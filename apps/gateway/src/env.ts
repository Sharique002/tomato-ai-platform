import type { GatewayEnvironment } from "@tomato-ai/contracts";
import type { WorkersAiBinding } from "@tomato-ai/providers";

export interface HyperdriveLikeBinding {
  connectionString: string;
}

export interface GatewayBindings {
  ENVIRONMENT?: string;
  SERVICE_VERSION?: string;
  ENABLE_EVAL_ENDPOINTS?: string;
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

export function resolveTimeoutMs(raw: string | undefined): number {
  if (!raw) {
    return 30_000;
  }
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 120_000) {
    return parsed;
  }
  return 30_000;
}

export function resolveDatabaseConnectionString(
  env: GatewayBindings
): string | null {
  return env.HYPERDRIVE?.connectionString || env.DATABASE_URL || null;
}
