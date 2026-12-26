import { z } from "zod";
import { TokenUsageSchema } from "./providers";

export const JsonSchemaObjectSchema = z.record(z.string(), z.unknown());
export type JsonSchemaObject = z.infer<typeof JsonSchemaObjectSchema>;

export const FunctionDefinitionSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/),
  description: z.string().optional(),
  parameters: JsonSchemaObjectSchema.optional(),
  strict: z.boolean().optional()
});
export type FunctionDefinition = z.infer<typeof FunctionDefinitionSchema>;

export const ChatToolDefinitionSchema = z.object({
  type: z.literal("function"),
  function: FunctionDefinitionSchema
});
export type ChatToolDefinition = z.infer<typeof ChatToolDefinitionSchema>;

export const NamedFunctionToolChoiceSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1).max(64)
  })
});
export type NamedFunctionToolChoice = z.infer<
  typeof NamedFunctionToolChoiceSchema
>;

export const ToolChoiceSchema = z.union([
  z.enum(["auto", "none", "required"]),
  NamedFunctionToolChoiceSchema
]);
export type ToolChoice = z.infer<typeof ToolChoiceSchema>;

export const AssistantToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string()
  })
});
export type AssistantToolCall = z.infer<typeof AssistantToolCallSchema>;

export const ChatRoleSchema = z.enum(["system", "user", "assistant", "tool"]);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const SystemMessageSchema = z.object({
  role: z.literal("system"),
  content: z.string(),
  name: z.string().min(1).max(64).optional()
});
export type SystemMessage = z.infer<typeof SystemMessageSchema>;

export const UserMessageSchema = z.object({
  role: z.literal("user"),
  content: z.string(),
  name: z.string().min(1).max(64).optional()
});
export type UserMessage = z.infer<typeof UserMessageSchema>;

export const AssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.string().nullable().optional(),
    name: z.string().min(1).max(64).optional(),
    tool_calls: z.array(AssistantToolCallSchema).min(1).optional(),
    refusal: z.string().nullable().optional()
  })
  .superRefine((msg, ctx) => {
    const hasContent = typeof msg.content === "string";
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (!hasContent && !hasToolCalls) {
      ctx.addIssue({
        code: "custom",
        message: "Assistant message must include content or at least one tool_call."
      });
    }
  });
export type AssistantMessage = z.infer<typeof AssistantMessageSchema>;

export const ToolMessageSchema = z.object({
  role: z.literal("tool"),
  content: z.string(),
  tool_call_id: z.string().min(1),
  name: z.string().min(1).max(64).optional()
});
export type ToolMessage = z.infer<typeof ToolMessageSchema>;

export const ChatMessageSchema = z.discriminatedUnion("role", [
  SystemMessageSchema,
  UserMessageSchema,
  AssistantMessageSchema,
  ToolMessageSchema
]);
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const StreamOptionsSchema = z.object({
  include_usage: z.boolean().optional()
});
export type StreamOptions = z.infer<typeof StreamOptionsSchema>;

export const ResponseFormatTextSchema = z.object({
  type: z.literal("text")
});

export const ResponseFormatJsonObjectSchema = z.object({
  type: z.literal("json_object")
});

export const ResponseFormatJsonSchemaSpecSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/),
  description: z.string().max(1024).optional(),
  schema: JsonSchemaObjectSchema,
  strict: z.boolean().optional()
});
export type ResponseFormatJsonSchemaSpec = z.infer<
  typeof ResponseFormatJsonSchemaSpecSchema
>;

export const ResponseFormatJsonSchemaSchema = z.object({
  type: z.literal("json_schema"),
  json_schema: ResponseFormatJsonSchemaSpecSchema
});

export const ResponseFormatSchema = z.discriminatedUnion("type", [
  ResponseFormatTextSchema,
  ResponseFormatJsonObjectSchema,
  ResponseFormatJsonSchemaSchema
]);
export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

export const ChatCompletionRequestSchema = z
  .object({
    model: z.string().min(1),
    messages: z.array(ChatMessageSchema).min(1),
    tools: z.array(ChatToolDefinitionSchema).min(1).optional(),
    tool_choice: ToolChoiceSchema.optional(),
    parallel_tool_calls: z.boolean().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    stream: z.boolean().optional().default(false),
    stream_options: StreamOptionsSchema.optional(),
    stop: z.union([z.string(), z.array(z.string()).min(1).max(4)]).optional(),
    response_format: ResponseFormatSchema.optional(),
    user: z.string().min(1).max(256).optional()
  })
  .superRefine((req, ctx) => {
    if (req.tool_choice && req.tool_choice !== "none") {
      if (!req.tools || req.tools.length === 0) {
        if (req.tool_choice !== "auto") {
          ctx.addIssue({
            code: "custom",
            path: ["tool_choice"],
            message: "tool_choice requires at least one tool definition."
          });
        }
      } else if (typeof req.tool_choice === "object") {
        const targetName = req.tool_choice.function.name;
        const found = req.tools.some((t) => t.function.name === targetName);
        if (!found) {
          ctx.addIssue({
            code: "custom",
            path: ["tool_choice", "function", "name"],
            message: `Requested tool_choice function "${targetName}" is not defined in tools.`
          });
        }
      }
    }

    if (req.stream_options && !req.stream) {
      ctx.addIssue({
        code: "custom",
        path: ["stream_options"],
        message: "stream_options may only be set when stream is true."
      });
    }
  });
export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

/**
 * Normalizes `max_completion_tokens` and legacy `max_tokens`, preferring
 * `max_completion_tokens` when both are provided.
 */
export function resolveMaxCompletionTokens(
  request: Pick<ChatCompletionRequest, "max_completion_tokens" | "max_tokens">
): number | undefined {
  return request.max_completion_tokens ?? request.max_tokens;
}

export const FinishReasonSchema = z.enum([
  "stop",
  "length",
  "tool_calls",
  "content_filter"
]);
export type FinishReason = z.infer<typeof FinishReasonSchema>;

export const ChatCompletionChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  message: z.object({
    role: z.literal("assistant"),
    content: z.string().nullable(),
    tool_calls: z.array(AssistantToolCallSchema).optional(),
    refusal: z.string().nullable().optional()
  }),
  finish_reason: FinishReasonSchema.nullable()
});
export type ChatCompletionChoice = z.infer<typeof ChatCompletionChoiceSchema>;

export const ChatCompletionResponseSchema = z.object({
  id: z.string().min(1),
  object: z.literal("chat.completion"),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(ChatCompletionChoiceSchema).min(1),
  usage: TokenUsageSchema.optional()
});
export type ChatCompletionResponse = z.infer<typeof ChatCompletionResponseSchema>;

export const ChatCompletionChunkToolCallDeltaSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().min(1).optional(),
  type: z.literal("function").optional(),
  function: z
    .object({
      name: z.string().min(1).optional(),
      arguments: z.string().optional()
    })
    .optional()
});

export const ChatCompletionChunkChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  delta: z.object({
    role: z.literal("assistant").optional(),
    content: z.string().nullable().optional(),
    tool_calls: z.array(ChatCompletionChunkToolCallDeltaSchema).optional(),
    refusal: z.string().nullable().optional()
  }),
  finish_reason: FinishReasonSchema.nullable().optional()
});

export const ChatCompletionChunkSchema = z.object({
  id: z.string().min(1),
  object: z.literal("chat.completion.chunk"),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(ChatCompletionChunkChoiceSchema),
  usage: TokenUsageSchema.nullable().optional()
});
export type ChatCompletionChunk = z.infer<typeof ChatCompletionChunkSchema>;
