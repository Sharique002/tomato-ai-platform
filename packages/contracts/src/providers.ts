import { z } from "zod";

export const SUPPORTED_PROVIDER_IDS = ["groq", "cloudflare-workers-ai"] as const;

export const ProviderIdSchema = z.enum(SUPPORTED_PROVIDER_IDS);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ProviderCapabilitiesSchema = z.object({
  chatCompletions: z.boolean(),
  streaming: z.boolean(),
  embeddings: z.boolean(),
  toolCalling: z.boolean(),
  jsonMode: z.boolean()
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const ProviderHealthStatusSchema = z.object({
  provider: ProviderIdSchema,
  status: z.enum([
    "healthy",
    "degraded",
    "unavailable",
    "configured",
    "unconfigured",
    "not_implemented"
  ]),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().optional()
});
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatusSchema>;

export const TokenUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  prompt_tokens_details: z.record(z.string(), z.unknown()).optional(),
  completion_tokens_details: z.record(z.string(), z.unknown()).optional()
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/**
 * Provider-specific metering metadata kept separate from standard OpenAI token usage.
 */
export const ProviderMeteringMetadataSchema = z.object({
  neurons: z.number().nonnegative().optional(),
  rawUsage: z.record(z.string(), z.unknown()).optional()
});
export type ProviderMeteringMetadata = z.infer<
  typeof ProviderMeteringMetadataSchema
>;

/**
 * Validated provider/model rate-card entry (separate from actual vendor invoicing).
 * Every rate must include its source and effective/last-verified date.
 */
export const ProviderCostProfileSchema = z.object({
  provider: ProviderIdSchema,
  model: z.string().min(1),
  inputCostPerMillionUsd: z.number().finite().nonnegative(),
  outputCostPerMillionUsd: z.number().finite().nonnegative(),
  source: z.string().min(1),
  lastVerified: z.string().min(1)
});
export type ProviderCostProfileContract = z.infer<typeof ProviderCostProfileSchema>;

export const EvalProvidersResponseSchema = z.object({
  providers: z.array(ProviderIdSchema)
});
export type EvalProvidersResponse = z.infer<typeof EvalProvidersResponseSchema>;
