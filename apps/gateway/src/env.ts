import type { GatewayEnvironment } from "@tomato-ai/contracts";
import type { WorkersAiBinding } from "@tomato-ai/providers";

export interface GatewayBindings {
  ENVIRONMENT?: string;
  SERVICE_VERSION?: string;
  GROQ_API_KEY?: string;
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
