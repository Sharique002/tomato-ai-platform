import { z } from "zod";

export const GatewayEnvironmentSchema = z.enum([
  "development",
  "staging",
  "production",
  "test"
]);
export type GatewayEnvironment = z.infer<typeof GatewayEnvironmentSchema>;

export const OpenAiErrorTypeSchema = z.enum([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "rate_limit_error",
  "not_implemented_error",
  "provider_error",
  "api_error"
]);
export type OpenAiErrorType = z.infer<typeof OpenAiErrorTypeSchema>;

export const OpenAiErrorEnvelopeSchema = z.object({
  error: z.object({
    message: z.string().min(1),
    type: OpenAiErrorTypeSchema,
    param: z.string().nullable().default(null),
    code: z.string().nullable().default(null)
  })
});
export type OpenAiErrorEnvelope = z.infer<typeof OpenAiErrorEnvelopeSchema>;

export const TenantContextSchema = z.object({
  teamId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  apiKeyId: z.string().min(1).max(128).optional()
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("tomato-ai-gateway"),
  version: z.string().min(1),
  environment: GatewayEnvironmentSchema,
  timestamp: z.iso.datetime(),
  capabilities: z.object({
    implemented: z.array(z.string()),
    notImplemented: z.array(z.string())
  })
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export function createOpenAiError(
  message: string,
  type: OpenAiErrorType,
  code: string | null = null,
  param: string | null = null
): OpenAiErrorEnvelope {
  return {
    error: {
      message,
      type,
      param,
      code
    }
  };
}
