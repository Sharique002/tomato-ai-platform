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

export const RoutingPolicySchema = z.enum([
  "balanced",
  "cheapest",
  "fastest",
  "best_quality"
]);
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const TeamPolicySchema = z.object({
  name: z.string().min(1).max(128),
  rpmLimit: z.number().int().positive().max(100_000),
  keyRpmLimit: z.number().int().positive().max(100_000).optional(),
  tokenBudget: z.number().int().nonnegative().optional(),
  budgetInr: z.string().regex(/^\d+(\.\d{1,4})?$/),
  blockedTopics: z.array(z.string().min(1).max(64)),
  routingPolicy: RoutingPolicySchema,
  defaultProvider: z.enum(["groq", "cloudflare-workers-ai"])
});
export type TeamPolicy = z.infer<typeof TeamPolicySchema>;

export const TenantContextSchema = z.object({
  teamId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  apiKeyId: z.string().min(1).max(128).optional(),
  policy: TeamPolicySchema.optional()
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

export const EvalTeamRequestSchema = z.object({
  rpm: z.number().int().positive().max(100_000).optional(),
  token_budget: z.number().int().nonnegative().optional(),
  budget_inr: z
    .number()
    .finite()
    .nonnegative()
    .max(9_999_999_999)
    .refine(
      (val) => {
        const str = val.toString();
        if (str.includes("e") || str.includes("E")) {
          return false;
        }
        const dot = str.indexOf(".");
        return dot === -1 || str.length - dot - 1 <= 4;
      },
      { message: "budget_inr supports at most 4 decimal places." }
    )
    .optional(),
  blocked_topics: z.array(z.string().trim().min(1).max(64)).max(50).optional()
});
export type EvalTeamRequest = z.infer<typeof EvalTeamRequestSchema>;

export const EvalTeamResponseSchema = z.object({
  api_key: z.string().regex(/^tmt_[A-Za-z0-9_-]{32,128}$/)
});
export type EvalTeamResponse = z.infer<typeof EvalTeamResponseSchema>;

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

export const SemanticCacheStatsSchema = z.object({
  team_id: z.string().min(1),
  hits: z.number().int().nonnegative(),
  misses: z.number().int().nonnegative(),
  writes: z.number().int().nonnegative(),
  bypasses: z.number().int().nonnegative(),
  embedding_errors: z.number().int().nonnegative(),
  hit_rate: z.number().finite().min(0).max(1)
});
export type SemanticCacheStats = z.infer<typeof SemanticCacheStatsSchema>;
