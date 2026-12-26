import { z } from "zod";
import { JsonSchemaObjectSchema } from "./chat";
import { PromptNameSchema, PromptVariablesInputSchema } from "./prompts";
import { ProviderIdSchema } from "./providers";

export const MAX_EVAL_CASES_PER_RUN = 5;
export const MAX_EVAL_CASES_PER_DATASET = 50;
export const MAX_EVAL_EXPECTED_OUTPUT_BYTES = 16_384;
export const EVAL_CASE_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const EvalRuleSchema = z.enum([
  "exact_normalized",
  "contains",
  "json_schema"
]);
export type EvalRule = z.infer<typeof EvalRuleSchema>;

export const EvalExecutionModeSchema = z.enum(["mock", "live"]);
export type EvalExecutionMode = z.infer<typeof EvalExecutionModeSchema>;

export const EvalCombinationKeySchema = z.enum(["A", "B", "C", "D"]);
export type EvalCombinationKey = z.infer<typeof EvalCombinationKeySchema>;

export const CreateEvalDatasetRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  description: z.string().max(1024).default(""),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type CreateEvalDatasetRequest = z.infer<
  typeof CreateEvalDatasetRequestSchema
>;

export const EvalCaseInputSchema = z
  .object({
    case_key: z.string().regex(EVAL_CASE_KEY_REGEX),
    variables: PromptVariablesInputSchema.default({}),
    rule: EvalRuleSchema,
    expected_output: z.string().min(1).max(MAX_EVAL_EXPECTED_OUTPUT_BYTES).optional(),
    expected_schema: JsonSchemaObjectSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).default({})
  })
  .superRefine((c, ctx) => {
    if (c.rule === "json_schema") {
      if (!c.expected_schema) {
        ctx.addIssue({
          code: "custom",
          path: ["expected_schema"],
          message: "expected_schema is required when rule is json_schema."
        });
      }
    } else if (!c.expected_output) {
      ctx.addIssue({
        code: "custom",
        path: ["expected_output"],
        message: "expected_output is required for exact_normalized and contains rules."
      });
    }
  });
export type EvalCaseInput = z.infer<typeof EvalCaseInputSchema>;

export const AddEvalDatasetCasesRequestSchema = z.object({
  cases: z.array(EvalCaseInputSchema).min(1).max(MAX_EVAL_CASES_PER_DATASET)
});
export type AddEvalDatasetCasesRequest = z.infer<
  typeof AddEvalDatasetCasesRequestSchema
>;

export const CreateEvalRunRequestSchema = z.object({
  dataset_id: z.string().uuid(),
  prompt_name: PromptNameSchema,
  version_a: z.number().int().positive(),
  version_b: z.number().int().positive(),
  model_a: z.string().trim().min(1).max(128).default("groq/openai/gpt-oss-20b"),
  model_b: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .default("cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash"),
  mode: EvalExecutionModeSchema.default("mock"),
  case_limit: z.number().int().min(1).max(MAX_EVAL_CASES_PER_RUN).default(MAX_EVAL_CASES_PER_RUN),
  temperature: z.number().min(0).max(2).optional(),
  max_completion_tokens: z.number().int().positive().max(4096).optional()
});
export type CreateEvalRunRequest = z.infer<typeof CreateEvalRunRequestSchema>;

export const EvalCombinationSummarySchema = z.object({
  combination_key: EvalCombinationKeySchema,
  prompt_version: z.number().int().positive(),
  model: z.string().min(1),
  provider: ProviderIdSchema.nullable(),
  execution_mode: EvalExecutionModeSchema,
  latency_source: z.enum(["measured", "simulated"]),
  cost_source: z.enum(["estimated", "unavailable", "mock"]),
  total_cases: z.number().int().nonnegative(),
  passed_cases: z.number().int().nonnegative(),
  failed_cases: z.number().int().nonnegative(),
  error_cases: z.number().int().nonnegative(),
  accuracy_pct: z.number().finite().min(0).max(100),
  avg_latency_ms: z.number().finite().nonnegative().nullable(),
  p50_latency_ms: z.number().finite().nonnegative().nullable(),
  p95_latency_ms: z.number().finite().nonnegative().nullable(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  total_tokens: z.number().int().nonnegative().nullable(),
  estimated_cost_inr: z.string().nullable()
});
export type EvalCombinationSummary = z.infer<typeof EvalCombinationSummarySchema>;
