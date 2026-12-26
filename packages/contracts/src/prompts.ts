import { z } from "zod";

export const PROMPT_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PROMPT_VAR_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
export const MAX_PROMPT_TEMPLATE_BYTES = 32_768;
export const MAX_PROMPT_VARIABLES = 50;
export const MAX_PROMPT_VARIABLE_VALUE_BYTES = 8_192;

export const PromptNameSchema = z.string().regex(PROMPT_NAME_REGEX);

export const PromptVariableTypeSchema = z.enum(["string", "number", "boolean"]);
export type PromptVariableType = z.infer<typeof PromptVariableTypeSchema>;

export const PromptVariableDefinitionSchema = z.object({
  type: PromptVariableTypeSchema.default("string"),
  required: z.boolean().default(true),
  description: z.string().max(256).optional()
});
export type PromptVariableDefinition = z.infer<typeof PromptVariableDefinitionSchema>;

export const PromptVariableSchemaMapSchema = z
  .record(z.string().regex(PROMPT_VAR_NAME_REGEX), PromptVariableDefinitionSchema)
  .refine((m) => Object.keys(m).length <= MAX_PROMPT_VARIABLES, {
    message: `At most ${MAX_PROMPT_VARIABLES} variables may be declared.`
  });
export type PromptVariableSchemaMap = z.infer<typeof PromptVariableSchemaMapSchema>;

export const PromptVariableValueSchema = z.union([
  z.string().max(MAX_PROMPT_VARIABLE_VALUE_BYTES),
  z.number().finite(),
  z.boolean()
]);
export type PromptVariableValue = z.infer<typeof PromptVariableValueSchema>;

export const PromptVariablesInputSchema = z
  .record(z.string().regex(PROMPT_VAR_NAME_REGEX), PromptVariableValueSchema)
  .refine((m) => Object.keys(m).length <= MAX_PROMPT_VARIABLES, {
    message: `At most ${MAX_PROMPT_VARIABLES} variables may be supplied.`
  });
export type PromptVariablesInput = z.infer<typeof PromptVariablesInputSchema>;

export const CreatePromptVersionFieldsSchema = z.object({
  system_template: z.string().max(MAX_PROMPT_TEMPLATE_BYTES).default(""),
  user_template: z.string().min(1).max(MAX_PROMPT_TEMPLATE_BYTES),
  variable_schema: PromptVariableSchemaMapSchema.default({}),
  metadata: z.record(z.string(), z.unknown()).default({})
});

export const CreatePromptRequestSchema = CreatePromptVersionFieldsSchema.extend({
  name: PromptNameSchema,
  description: z.string().max(1024).default("")
});
export type CreatePromptRequest = z.infer<typeof CreatePromptRequestSchema>;

export const CreatePromptVersionRequestSchema = CreatePromptVersionFieldsSchema;
export type CreatePromptVersionRequest = z.infer<
  typeof CreatePromptVersionRequestSchema
>;

export const PromotePromptRequestSchema = z.object({
  version: z.number().int().positive()
});
export type PromotePromptRequest = z.infer<typeof PromotePromptRequestSchema>;

export const ChatPromptReferenceSchema = z.object({
  name: PromptNameSchema,
  version: z.number().int().positive().optional(),
  variables: PromptVariablesInputSchema.default({})
});
export type ChatPromptReference = z.infer<typeof ChatPromptReferenceSchema>;

export const PromptTemplateContractSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  name: PromptNameSchema,
  description: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  active_version: z.number().int().positive().nullable().optional()
});
export type PromptTemplateContract = z.infer<typeof PromptTemplateContractSchema>;

export const PromptVersionContractSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  prompt_id: z.string().uuid(),
  version: z.number().int().positive(),
  system_template: z.string(),
  user_template: z.string(),
  variable_schema: PromptVariableSchemaMapSchema,
  metadata: z.record(z.string(), z.unknown()),
  created_by: z.string().nullable(),
  created_at: z.string()
});
export type PromptVersionContract = z.infer<typeof PromptVersionContractSchema>;

export const PromptDeploymentContractSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  prompt_id: z.string().uuid(),
  prompt_version_id: z.string().uuid(),
  version: z.number().int().positive(),
  promoted_by: z.string().nullable(),
  is_active: z.boolean(),
  promoted_at: z.string()
});
export type PromptDeploymentContract = z.infer<
  typeof PromptDeploymentContractSchema
>;
