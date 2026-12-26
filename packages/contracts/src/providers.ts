import { z } from "zod";

export const ProviderIdSchema = z.enum(["groq", "cloudflare-workers-ai"]);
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
  status: z.enum(["healthy", "degraded", "unavailable", "not_implemented"]),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().optional()
});
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatusSchema>;

export const TokenUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative()
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;
