import { z } from "zod";
import { ProviderIdSchema } from "./providers";

export const ModelObjectSchema = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  created: z.number().int().nonnegative(),
  owned_by: ProviderIdSchema
});
export type ModelObject = z.infer<typeof ModelObjectSchema>;

export const ModelListResponseSchema = z.object({
  object: z.literal("list"),
  data: z.array(ModelObjectSchema)
});
export type ModelListResponse = z.infer<typeof ModelListResponseSchema>;
