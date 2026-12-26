import { z } from "zod";

export const EmbeddingInputSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1)
]);
export type EmbeddingInput = z.infer<typeof EmbeddingInputSchema>;

export const EmbeddingRequestSchema = z.object({
  model: z.string().min(1),
  input: EmbeddingInputSchema,
  encoding_format: z.enum(["float"]).optional().default("float"),
  dimensions: z.number().int().positive().optional(),
  user: z.string().min(1).max(256).optional()
});
export type EmbeddingRequest = z.infer<typeof EmbeddingRequestSchema>;

export const EmbeddingVectorSchema = z.object({
  object: z.literal("embedding"),
  index: z.number().int().nonnegative(),
  embedding: z.array(z.number().finite()).min(1)
});
export type EmbeddingVector = z.infer<typeof EmbeddingVectorSchema>;

export const EmbeddingResponseSchema = z.object({
  object: z.literal("list"),
  data: z.array(EmbeddingVectorSchema).min(1),
  model: z.string().min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative()
  })
});
export type EmbeddingResponse = z.infer<typeof EmbeddingResponseSchema>;
