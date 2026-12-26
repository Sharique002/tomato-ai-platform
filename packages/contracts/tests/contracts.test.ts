import { describe, expect, it } from "vitest";
import {
  ChatCompletionChunkSchema,
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  EmbeddingRequestSchema,
  EmbeddingResponseSchema,
  EvalProvidersResponseSchema,
  EvalTeamRequestSchema,
  EvalTeamResponseSchema,
  HealthResponseSchema,
  ModelListResponseSchema,
  OpenAiErrorEnvelopeSchema,
  RoutingPolicySchema,
  TeamPolicySchema,
  TenantContextSchema,
  createOpenAiError,
  resolveMaxCompletionTokens
} from "../src/index";

describe("@tomato-ai/contracts", () => {
  it("validates a minimal chat completion request and defaults stream to false", () => {
    const parsed = ChatCompletionRequestSchema.parse({
      model: "openai/gpt-oss-20b",
      messages: [{ role: "user", content: "Hello Tomato AI" }]
    });

    expect(parsed.stream).toBe(false);
    expect(parsed.messages).toHaveLength(1);
  });

  it("supports system, user, assistant (nullable content + tool_calls), and tool messages", () => {
    const parsed = ChatCompletionRequestSchema.safeParse({
      model: "openai/gpt-oss-20b",
      messages: [
        { role: "system", content: "You are a helpful gateway assistant." },
        { role: "user", content: "What is the weather in Bengaluru?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_weather_1",
              type: "function",
              function: {
                name: "get_weather",
                arguments: '{"city":"Bengaluru"}'
              }
            }
          ]
        },
        {
          role: "tool",
          tool_call_id: "call_weather_1",
          content: '{"temp_c":24}'
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Fetch weather for a city.",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"]
            }
          }
        }
      ],
      tool_choice: { type: "function", function: { name: "get_weather" } },
      parallel_tool_calls: false,
      stream: true,
      stream_options: { include_usage: true },
      stop: ["DONE"]
    });

    expect(parsed.success).toBe(true);
  });

  it("validates tool_choice variants and rejects invalid tool references or empty tool_call_id", () => {
    const baseTool = {
      type: "function" as const,
      function: {
        name: "lookup",
        parameters: { type: "object", properties: {} }
      }
    };

    for (const toolChoice of ["auto", "none", "required"] as const) {
      expect(
        ChatCompletionRequestSchema.safeParse({
          model: "openai/gpt-oss-20b",
          messages: [{ role: "user", content: "hi" }],
          tools: [baseTool],
          tool_choice: toolChoice
        }).success
      ).toBe(true);
    }

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
        tool_choice: "required"
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
        tools: [baseTool],
        tool_choice: { type: "function", function: { name: "missing_fn" } }
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "tool", content: "result" }]
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "assistant", content: null }]
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
        stream_options: { include_usage: true }
      }).success
    ).toBe(false);
  });

  it("normalizes max_completion_tokens and legacy max_tokens cleanly", () => {
    expect(
      resolveMaxCompletionTokens({ max_completion_tokens: 512, max_tokens: 128 })
    ).toBe(512);
    expect(resolveMaxCompletionTokens({ max_tokens: 256 })).toBe(256);
    expect(resolveMaxCompletionTokens({})).toBeUndefined();
  });

  it("rejects chat completion requests with empty messages or invalid temperature", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: []
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
        temperature: 2.5
      }).success
    ).toBe(false);
  });

  it("validates chat responses with tool_calls, missing usage, and streaming chunks", () => {
    expect(
      ChatCompletionResponseSchema.safeParse({
        id: "chatcmpl-test-001",
        object: "chat.completion",
        created: 1_766_748_000,
        model: "openai/gpt-oss-20b",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
      }).success
    ).toBe(true);

    expect(
      ChatCompletionResponseSchema.safeParse({
        id: "chatcmpl-test-002",
        object: "chat.completion",
        created: 1_766_748_000,
        model: "@cf/zai-org/glm-4.7-flash",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "ping", arguments: "{}" }
                }
              ]
            },
            finish_reason: "tool_calls"
          }
        ]
      }).success
    ).toBe(true);

    expect(
      ChatCompletionChunkSchema.safeParse({
        id: "chatcmpl-chunk-1",
        object: "chat.completion.chunk",
        created: 1_766_748_000,
        model: "openai/gpt-oss-20b",
        choices: [],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      }).success
    ).toBe(true);
  });

  it("validates embedding requests with string or array inputs and rejects empty inputs", () => {
    expect(
      EmbeddingRequestSchema.parse({
        model: "@cf/baai/bge-small-en-v1.5",
        input: "tomato gateway request"
      }).encoding_format
    ).toBe("float");

    expect(
      EmbeddingRequestSchema.safeParse({
        model: "@cf/baai/bge-small-en-v1.5",
        input: ["one", "two"]
      }).success
    ).toBe(true);

    expect(
      EmbeddingRequestSchema.safeParse({
        model: "@cf/baai/bge-small-en-v1.5",
        input: []
      }).success
    ).toBe(false);
  });

  it("validates embedding responses, model lists, eval providers, and eval team payloads", () => {
    expect(
      EmbeddingResponseSchema.safeParse({
        object: "list",
        model: "@cf/baai/bge-small-en-v1.5",
        data: [{ object: "embedding", index: 0, embedding: [1, 0, 0] }],
        usage: { prompt_tokens: 3, total_tokens: 3 }
      }).success
    ).toBe(true);

    expect(
      ModelListResponseSchema.safeParse({
        object: "list",
        data: [
          {
            id: "openai/gpt-oss-20b",
            object: "model",
            created: 1_766_748_000,
            owned_by: "groq"
          }
        ]
      }).success
    ).toBe(true);

    expect(
      EvalProvidersResponseSchema.parse({
        providers: ["groq", "cloudflare-workers-ai"]
      }).providers
    ).toEqual(["groq", "cloudflare-workers-ai"]);

    expect(EvalTeamRequestSchema.safeParse({}).success).toBe(true);
    expect(
      EvalTeamRequestSchema.safeParse({
        rpm: 60,
        budget_inr: 500.25,
        blocked_topics: ["politics", "medical"]
      }).success
    ).toBe(true);
    expect(EvalTeamRequestSchema.safeParse({ rpm: 0 }).success).toBe(false);
    expect(EvalTeamRequestSchema.safeParse({ budget_inr: -1 }).success).toBe(false);
    expect(EvalTeamRequestSchema.safeParse({ budget_inr: 1.12345 }).success).toBe(false);
    expect(
      EvalTeamResponseSchema.safeParse({
        api_key: `tmt_${"a".repeat(43)}`
      }).success
    ).toBe(true);
  });

  it("validates routing policy, team policy, error envelopes, tenant context, and health payloads", () => {
    expect(RoutingPolicySchema.safeParse("cheapest").success).toBe(true);
    expect(
      TeamPolicySchema.safeParse({
        name: "team-a",
        rpmLimit: 60,
        budgetInr: "500.0000",
        blockedTopics: ["medical"],
        routingPolicy: "balanced",
        defaultProvider: "groq"
      }).success
    ).toBe(true);

    const err = createOpenAiError(
      "Not implemented",
      "not_implemented_error",
      "todo"
    );
    expect(OpenAiErrorEnvelopeSchema.safeParse(err).success).toBe(true);

    expect(
      TenantContextSchema.safeParse({
        teamId: "team_a",
        requestId: "req-123"
      }).success
    ).toBe(true);

    expect(
      HealthResponseSchema.safeParse({
        status: "ok",
        service: "tomato-ai-gateway",
        version: "0.1.0",
        environment: "test",
        timestamp: "2026-12-26T12:00:00.000Z",
        capabilities: {
          implemented: ["health"],
          notImplemented: ["rate-limiting-and-quotas"]
        }
      }).success
    ).toBe(true);
  });
});
