import { describe, expect, it } from "vitest";
import {
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  EmbeddingRequestSchema,
  EmbeddingResponseSchema,
  HealthResponseSchema,
  ModelListResponseSchema,
  OpenAiErrorEnvelopeSchema,
  TenantContextSchema,
  createOpenAiError
} from "../src/index";

describe("@tomato-ai/contracts", () => {
  it("validates a minimal chat completion request and defaults stream to false", () => {
    const parsed = ChatCompletionRequestSchema.parse({
      model: "llama-3.1-8b-instant",
      messages: [{ role: "user", content: "Hello Tomato AI" }]
    });

    expect(parsed.stream).toBe(false);
    expect(parsed.messages).toHaveLength(1);
  });

  it("rejects chat completion requests with empty messages or invalid temperature", () => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "llama-3.1-8b-instant",
        messages: []
      }).success
    ).toBe(false);

    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "llama-3.1-8b-instant",
        messages: [{ role: "user", content: "hi" }],
        temperature: 2.5
      }).success
    ).toBe(false);
  });

  it("validates a chat completion response payload", () => {
    const result = ChatCompletionResponseSchema.safeParse({
      id: "chatcmpl-test-001",
      object: "chat.completion",
      created: 1_766_748_000,
      model: "llama-3.1-8b-instant",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "OK" },
          finish_reason: "stop"
        }
      ],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
    });

    expect(result.success).toBe(true);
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

  it("validates embedding responses and model lists", () => {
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
            id: "llama-3.1-8b-instant",
            object: "model",
            created: 1_766_748_000,
            owned_by: "groq"
          }
        ]
      }).success
    ).toBe(true);
  });

  it("builds valid OpenAI-compatible error envelopes, tenant context, and health payloads", () => {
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
          notImplemented: ["groq-http-adapter"]
        }
      }).success
    ).toBe(true);
  });
});
