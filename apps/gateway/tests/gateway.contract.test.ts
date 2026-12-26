import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalProvidersResponseSchema,
  HealthResponseSchema,
  OpenAiErrorEnvelopeSchema
} from "@tomato-ai/contracts";
import { createApp } from "../src/app";

const BASE_TEST_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_gateway_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-mock-gateway",
  CLOUDFLARE_API_TOKEN: "cf_mock_gateway_token_123456"
};

describe("@tomato-ai/gateway contract tests", () => {
  it("GET /health returns a schema-valid response with x-request-id and honest capability lists", async () => {
    const app = createApp();
    const res = await app.request("/health", {}, BASE_TEST_ENV);

    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();

    const parsed = HealthResponseSchema.parse(await res.json());
    expect(parsed.status).toBe("ok");
    expect(parsed.environment).toBe("test");
    expect(parsed.capabilities.implemented).toContain("groq-chat-adapter");
    expect(parsed.capabilities.implemented).toContain(
      "cloudflare-workers-ai-rest-adapter"
    );
    expect(parsed.capabilities.notImplemented).toContain(
      "team-auth-and-api-keys"
    );
    expect(parsed.capabilities.notImplemented).toContain(
      "persistent-team-provisioning"
    );
  });

  it("propagates a safe caller-supplied x-request-id and replaces unsafe values", async () => {
    const app = createApp();

    const safeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "req_safe-123.abc" } },
      BASE_TEST_ENV
    );
    expect(safeRes.headers.get("x-request-id")).toBe("req_safe-123.abc");

    const unsafeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "bad header with spaces!" } },
      BASE_TEST_ENV
    );
    const replaced = unsafeRes.headers.get("x-request-id");
    expect(replaced).toBeTruthy();
    expect(replaced).not.toBe("bad header with spaces!");
  });

  it("GET / reports phase 02a status without claiming embeddings or auth are implemented", async () => {
    const app = createApp();
    const res = await app.request("/", {}, BASE_TEST_ENV);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      providersRegistered: Array<{
        id: string;
        chatImplemented: boolean;
        embeddingsImplemented: boolean;
        configured: boolean;
      }>;
    };
    expect(body.status).toBe("phase_02a_multi_provider_gateway");
    expect(body.providersRegistered).toHaveLength(2);
    expect(body.providersRegistered.every((p) => p.chatImplemented)).toBe(true);
    expect(body.providersRegistered.every((p) => !p.embeddingsImplemented)).toBe(
      true
    );
    expect(body.providersRegistered.every((p) => p.configured)).toBe(true);
  });

  it("GET /api/eval/providers is disabled by default and returns exact provider IDs when flagged on", async () => {
    const app = createApp();

    const disabledRes = await app.request(
      "/api/eval/providers",
      {},
      BASE_TEST_ENV
    );
    expect(disabledRes.status).toBe(404);

    const enabledRes = await app.request(
      "/api/eval/providers",
      {},
      { ...BASE_TEST_ENV, ENABLE_EVAL_ENDPOINTS: "true" }
    );
    expect(enabledRes.status).toBe(200);
    const parsed = EvalProvidersResponseSchema.parse(await enabledRes.json());
    expect(parsed).toEqual({
      providers: ["groq", "cloudflare-workers-ai"]
    });
  });

  it("POST /v1/chat/completions validates JSON, schema, and supported provider/model", async () => {
    const app = createApp();

    const badJsonRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json"
      },
      BASE_TEST_ENV
    );
    expect(badJsonRes.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await badJsonRes.json()).error.code).toBe(
      "invalid_json"
    );

    const badSchemaRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-oss-20b", messages: [] })
      },
      BASE_TEST_ENV
    );
    expect(badSchemaRes.status).toBe(400);
    expect(
      OpenAiErrorEnvelopeSchema.parse(await badSchemaRes.json()).error.param
    ).toBe("messages");

    const unsupportedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "paid-vendor/expensive-model",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(unsupportedRes.status).toBe(400);
    expect(
      OpenAiErrorEnvelopeSchema.parse(await unsupportedRes.json()).error.code
    ).toBe("unsupported_model");
  });

  it("routes non-stream chat completions to Groq and Cloudflare with OpenAI-compatible JSON", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;

      if (url.includes("api.groq.com")) {
        expect(sent.model).toBe("openai/gpt-oss-20b");
        expect(sent.reasoning_effort).toBe("low");
        expect(sent.include_reasoning).toBe(false);
        expect(sent).not.toHaveProperty("chat_template_kwargs");
        return new Response(
          JSON.stringify({
            id: "chatcmpl-gw-groq",
            object: "chat.completion",
            created: 1_766_749_000,
            model: "openai/gpt-oss-20b",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "groq ok" },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      expect(url).toContain(
        "/accounts/acct-mock-gateway/ai/v1/chat/completions"
      );
      expect(sent.model).toBe("@cf/zai-org/glm-4.7-flash");
      expect(sent.chat_template_kwargs).toEqual({ enable_thinking: false });
      return new Response(
        JSON.stringify({
          id: "chatcmpl-gw-cf",
          object: "chat.completion",
          created: 1_766_749_001,
          model: "@cf/zai-org/glm-4.7-flash",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "cf ok" },
              finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 6,
            completion_tokens: 3,
            total_tokens: 9,
            neurons: 2.1
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const app = createApp({ fetchImpl: fetchMock });

    const groqRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-groq-01"
        },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [{ role: "user", content: "ping" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(groqRes.status).toBe(200);
    expect(groqRes.headers.get("x-request-id")).toBe("req-groq-01");
    expect(groqRes.headers.get("x-tomato-provider")).toBe("groq");
    expect(
      ChatCompletionResponseSchema.parse(await groqRes.json()).choices[0]
        ?.message.content
    ).toBe("groq ok");

    const cfRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "@cf/zai-org/glm-4.7-flash",
          messages: [{ role: "user", content: "ping" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(cfRes.status).toBe(200);
    expect(cfRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    const cfBody = ChatCompletionResponseSchema.parse(await cfRes.json());
    expect(cfBody.choices[0]?.message.content).toBe("cf ok");
    // Neurons stay separate from OpenAI-standard response.usage
    expect(cfBody.usage).not.toHaveProperty("neurons");
  });

  it("streams SSE incrementally with text/event-stream, x-request-id, and [DONE]", async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"s1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"role":"assistant","content":"chunk1"},"finish_reason":null}]}\n\n'
            )
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    });

    const app = createApp({ fetchImpl: fetchMock });
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-stream-1"
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8"
    );
    expect(res.headers.get("x-request-id")).toBe("req-stream-1");
    expect(res.headers.get("x-tomato-provider")).toBe("groq");

    const text = await res.text();
    expect(text).toContain('"content":"chunk1"');
    expect(text).toContain("data: [DONE]\n\n");
  });

  it("preserves tool_calls responses and maps provider errors to OpenAI envelopes", async () => {
    const toolFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-tool-gw",
            object: "chat.completion",
            created: 1_766_749_010,
            model: "openai/gpt-oss-20b",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_gw_1",
                      type: "function",
                      function: {
                        name: "sum",
                        arguments: '{"a":1,"b":2}'
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ],
            usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    const toolApp = createApp({ fetchImpl: toolFetch });
    const toolRes = await toolApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          messages: [{ role: "user", content: "add 1 and 2" }],
          tools: [
            {
              type: "function",
              function: {
                name: "sum",
                parameters: { type: "object" }
              }
            }
          ]
        })
      },
      BASE_TEST_ENV
    );
    expect(toolRes.status).toBe(200);
    const toolBody = ChatCompletionResponseSchema.parse(await toolRes.json());
    expect(toolBody.choices[0]?.message.tool_calls?.[0]?.function.arguments).toBe(
      '{"a":1,"b":2}'
    );

    const errFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ error: { message: "Too many requests" } }),
          { status: 429, headers: { "retry-after": "5" } }
        )
    );
    const errApp = createApp({ fetchImpl: errFetch });
    const errRes = await errApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(errRes.status).toBe(429);
    expect(errRes.headers.get("retry-after")).toBe("5");
    expect(OpenAiErrorEnvelopeSchema.parse(await errRes.json()).error.type).toBe(
      "rate_limit_error"
    );

    // Pre-stream error must return JSON error status, never 200 SSE
    const streamErrRes = await errApp.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_TEST_ENV
    );
    expect(streamErrRes.status).toBe(429);
    expect(streamErrRes.headers.get("content-type")).toContain(
      "application/json"
    );
  });

  it("returns 503 when target provider credentials are not configured", async () => {
    const app = createApp();
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          messages: [{ role: "user", content: "hi" }]
        })
      },
      { ENVIRONMENT: "test", SERVICE_VERSION: "0.1.0" }
    );
    expect(res.status).toBe(503);
    expect(OpenAiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe(
      "provider_not_configured"
    );
  });

  it("keeps GET /v1/models and POST /v1/embeddings as honest 501 stubs", async () => {
    const app = createApp();

    const modelsRes = await app.request("/v1/models", {}, BASE_TEST_ENV);
    expect(modelsRes.status).toBe(501);
    expect(OpenAiErrorEnvelopeSchema.parse(await modelsRes.json()).error.code).toBe(
      "models_not_implemented"
    );

    const invalidEmbRes = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "@cf/baai/bge-small-en-v1.5", input: "" })
      },
      BASE_TEST_ENV
    );
    expect(invalidEmbRes.status).toBe(400);

    const validEmbRes = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "@cf/baai/bge-small-en-v1.5",
          input: "tomato gateway request"
        })
      },
      BASE_TEST_ENV
    );
    expect(validEmbRes.status).toBe(501);
    expect(
      OpenAiErrorEnvelopeSchema.parse(await validEmbRes.json()).error.code
    ).toBe("embeddings_not_implemented");
  });

  it("returns 404 with OpenAI-compatible error envelope for unknown routes", async () => {
    const app = createApp();
    const res = await app.request("/does-not-exist", {}, BASE_TEST_ENV);

    expect(res.status).toBe(404);
    const err = OpenAiErrorEnvelopeSchema.parse(await res.json());
    expect(err.error.type).toBe("not_found_error");
    expect(err.error.code).toBe("route_not_found");
  });
});
