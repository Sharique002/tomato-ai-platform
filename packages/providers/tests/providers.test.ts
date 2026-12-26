import { describe, expect, it, vi } from "vitest";
import {
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  GROQ_DEFAULT_MODEL,
  ProviderAdapterError,
  ProviderRegistry,
  buildCloudflareEndpointUrl,
  buildCloudflareRequestBody,
  buildGroqRequestBody,
  createCloudflareWorkersAiAdapter,
  createGroqAdapter
} from "../src/index";

const TEST_CONTEXT = {
  tenant: { teamId: "team_a", requestId: "req-test-001" }
};

function createSseResponse(
  chunks: string[],
  headers: Record<string, string> = {}
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers }
  });
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

describe("@tomato-ai/providers registry & configuration", () => {
  it("registers Groq and Cloudflare adapters and filters by capability", () => {
    const registry = new ProviderRegistry()
      .register(createGroqAdapter())
      .register(createCloudflareWorkersAiAdapter());

    expect(registry.list()).toHaveLength(2);
    expect(registry.listChatProviders().map((p) => p.id)).toEqual([
      "groq",
      "cloudflare-workers-ai"
    ]);
    expect(registry.listEmbeddingProviders().map((p) => p.id)).toEqual([
      "cloudflare-workers-ai"
    ]);
  });

  it("rejects duplicate provider registration and invalid URLs", () => {
    const registry = new ProviderRegistry().register(createGroqAdapter());
    expect(() => registry.register(createGroqAdapter())).toThrow(/already registered/);
    expect(() => createGroqAdapter({ baseUrl: "not-a-url" })).toThrow();
    expect(() => createCloudflareWorkersAiAdapter({ baseUrl: "not-a-url" })).toThrow();
  });

  it("reports configured/unconfigured health without network calls and fails safely when unconfigured", async () => {
    const groqUnconf = createGroqAdapter();
    const cfUnconf = createCloudflareWorkersAiAdapter();

    expect((await groqUnconf.healthCheck()).status).toBe("unconfigured");
    expect((await cfUnconf.healthCheck()).status).toBe("unconfigured");

    await expect(
      groqUnconf.chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ code: "provider_not_configured", statusCode: 503 });

    await expect(
      cfUnconf.chatCompletion(
        { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ code: "provider_not_configured", statusCode: 503 });

    expect(
      (await createGroqAdapter({ apiKey: "gsk_test_fake_key_123456" }).healthCheck()).status
    ).toBe("configured");
    expect(
      (
        await createCloudflareWorkersAiAdapter({
          accountId: "acct-test-123",
          apiToken: "cf-test-token-123456"
        }).healthCheck()
      ).status
    ).toBe("configured");
  });

  it("calls Cloudflare Workers AI /ai/v1/embeddings and validates 384-d finite vectors", async () => {
    const vec384 = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
    const cf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-test-123", apiToken: "cf-test-token-123456" },
      {
        fetchImpl: async (input) => {
          expect(String(input)).toBe(
            "https://api.cloudflare.com/client/v4/accounts/acct-test-123/ai/v1/embeddings"
          );
          return new Response(
            JSON.stringify({
              object: "list",
              model: "@cf/baai/bge-small-en-v1.5",
              data: [{ object: "embedding", index: 0, embedding: vec384 }],
              usage: { prompt_tokens: 2, total_tokens: 2 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
      }
    );
    const res = await cf.createEmbedding(
      { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
      TEST_CONTEXT
    );
    expect(res.data.data[0]?.embedding).toHaveLength(384);
  });

  it("rejects wrong-dimension, zero, quota-exhausted, timed-out, and unauthorized Cloudflare embedding responses", async () => {
    // Wrong dimension (3 instead of 384)
    const badDimCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-dim", apiToken: "cf-dim-token-123456" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              object: "list",
              model: "@cf/baai/bge-small-en-v1.5",
              data: [{ object: "embedding", index: 0, embedding: [1, 0, 0] }],
              usage: { prompt_tokens: 2, total_tokens: 2 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      }
    );
    await expect(
      badDimCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ code: "invalid_embedding_dimension", statusCode: 502 });

    // Zero vector (invalid for cosine similarity)
    const zeroVec = Array.from({ length: 384 }, () => 0);
    const zeroCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-zero", apiToken: "cf-zero-token-123456" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              object: "list",
              model: "@cf/baai/bge-small-en-v1.5",
              data: [{ object: "embedding", index: 0, embedding: zeroVec }],
              usage: { prompt_tokens: 2, total_tokens: 2 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      }
    );
    await expect(
      zeroCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ code: "invalid_embedding_vector", statusCode: 502 });

    // Invalid response shape
    const badShapeCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-shape", apiToken: "cf-shape-token-123456" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ wrong: true }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
      }
    );
    await expect(
      badShapeCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ code: "invalid_provider_response", statusCode: 502 });

    // HTTP 429 free-quota exhaustion
    const quotaCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-429", apiToken: "cf-429-token-123456" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ errors: [{ message: "daily neuron allocation exceeded" }] }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "60" }
          })
      }
    );
    await expect(
      quotaCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ statusCode: 429, retryable: true });

    // Secret redaction on HTTP 401
    const secret = "cf_embed_secret_value_do_not_leak";
    const authCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-401", apiToken: secret },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ errors: [{ message: `Invalid token ${secret}` }] }), {
            status: 401,
            headers: { "content-type": "application/json" }
          })
      }
    );
    try {
      await authCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        TEST_CONTEXT
      );
      throw new Error("Expected 401 error");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderAdapterError);
      expect((err as ProviderAdapterError).statusCode).toBe(502);
      expect((err as ProviderAdapterError).retryable).toBe(false);
      expect((err as ProviderAdapterError).message).not.toContain(secret);
    }

    // Timeout abort handling
    const timeoutCf = createCloudflareWorkersAiAdapter(
      { accountId: "acct-to", apiToken: "cf-to-token-123456", timeoutMs: 25 },
      {
        fetchImpl: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          })
      }
    );
    await expect(
      timeoutCf.createEmbedding(
        { model: "@cf/baai/bge-small-en-v1.5", input: "tomato", encoding_format: "float" },
        { ...TEST_CONTEXT, timeoutMs: 25 }
      )
    ).rejects.toMatchObject({ code: "provider_timeout", retryable: true });
  });
});

describe("Groq adapter", () => {
  it("constructs verified GPT-OSS 20B payloads without chat_template_kwargs", () => {
    const adapter = createGroqAdapter({ apiKey: "gsk_test_fake_key_123456" });
    const body = buildGroqRequestBody(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hello" }], max_tokens: 200, stream: false },
      adapter.config
    );

    expect(body.model).toBe("openai/gpt-oss-20b");
    expect(body.reasoning_effort).toBe("low");
    expect(body.include_reasoning).toBe(false);
    expect(body.max_completion_tokens).toBe(200);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("chat_template_kwargs");
    expect(Object.isFrozen(adapter.config)).toBe(true);
  });

  it("handles successful completion, usage details, and Authorization header", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          id: "chatcmpl-groq-1",
          object: "chat.completion",
          created: 1_766_748_100,
          model: "openai/gpt-oss-20b",
          choices: [{ index: 0, message: { role: "assistant", content: "Hello from Groq mock!" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            completion_tokens_details: { reasoning_tokens: 2 }
          }
        }),
        { status: 200, headers: { "content-type": "application/json", "x-request-id": "groq-req-1" } }
      );
    });

    const adapter = createGroqAdapter({ apiKey: "gsk_mock_secret_value_999" }, { fetchImpl: fetchMock });
    const result = await adapter.chatCompletion(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
      TEST_CONTEXT
    );

    expect(capturedUrl).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect((capturedInit?.headers as Record<string, string>).authorization).toBe("Bearer gsk_mock_secret_value_999");
    expect(result.data.choices[0]?.message.content).toBe("Hello from Groq mock!");
    expect(result.data.usage?.total_tokens).toBe(15);
    expect(result.data.usage?.completion_tokens_details).toEqual({ reasoning_tokens: 2 });
    expect(result.meta.upstreamRequestId).toBe("groq-req-1");
  });

  it("preserves function calling requests and tool_calls responses verbatim", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.tool_choice).toEqual({ type: "function", function: { name: "get_status" } });
      expect(sent.parallel_tool_calls).toBe(false);

      return new Response(
        JSON.stringify({
          id: "chatcmpl-groq-tool",
          object: "chat.completion",
          created: 1_766_748_101,
          model: "openai/gpt-oss-20b",
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_status", arguments: '{"service":"gateway"}' } }]
            },
            finish_reason: "tool_calls"
          }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const adapter = createGroqAdapter({ apiKey: "gsk_mock_secret_value_999" }, { fetchImpl: fetchMock });
    const result = await adapter.chatCompletion(
      {
        model: GROQ_DEFAULT_MODEL,
        messages: [{ role: "user", content: "Check gateway status" }],
        tools: [{
          type: "function",
          function: {
            name: "get_status",
            parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] }
          }
        }],
        tool_choice: { type: "function", function: { name: "get_status" } },
        parallel_tool_calls: false,
        stream: false
      },
      TEST_CONTEXT
    );

    expect(result.data.choices[0]?.finish_reason).toBe("tool_calls");
    expect(result.data.choices[0]?.message.content).toBeNull();
    expect(result.data.choices[0]?.message.tool_calls).toEqual([
      { id: "call_abc", type: "function", function: { name: "get_status", arguments: '{"service":"gateway"}' } }
    ]);
  });

  it("handles missing usage, empty content, and reasoning-only edge cases without crashing", async () => {
    const adapter = createGroqAdapter(
      { apiKey: "gsk_mock_secret_value_999" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-edge-1",
              object: "chat.completion",
              created: 1_766_748_102,
              model: "openai/gpt-oss-20b",
              choices: [{
                index: 0,
                message: { role: "assistant", content: "", reasoning: "internal chain of thought" },
                finish_reason: "length"
              }]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      }
    );

    const result = await adapter.chatCompletion(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "think" }], stream: false },
      TEST_CONTEXT
    );

    expect(result.data.usage).toBeUndefined();
    expect(result.data.choices[0]?.message.content).toBe("");
    expect(result.meta.reasoningPresent).toBe(true);
    expect(result.meta.reasoningOnly).toBe(true);
  });

  it("streams SSE incrementally across split chunks and forwards [DONE]", async () => {
    const encoder = new TextEncoder();
    let controllerRef!: ReadableStreamDefaultController<Uint8Array>;
    let upstreamCancelled = false;

    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        controller.enqueue(
          encoder.encode(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"},"finish_reason":null}]}\r\n\r\n'
          )
        );
      },
      cancel() {
        upstreamCancelled = true;
      }
    });

    const adapter = createGroqAdapter(
      { apiKey: "gsk_mock_secret_value_999" },
      { fetchImpl: async () => new Response(upstreamStream, { status: 200, headers: { "content-type": "text/event-stream" } }) }
    );

    const streamResult = await adapter.chatCompletionStream(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "stream" }], stream: true },
      TEST_CONTEXT
    );
    const reader = streamResult.stream.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain('"content":"Hel"');

    controllerRef.enqueue(encoder.encode('data: {"id":"c1","object":"chat.completion.chunk",'));
    controllerRef.enqueue(
      encoder.encode('"created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    );
    // Intentionally leave upstream open: [DONE] must close downstream and cancel upstream.

    let remainder = "";
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remainder += decoder.decode(next.value, { stream: true });
    }
    expect(remainder).toContain('"content":"lo"');
    expect(remainder).toContain("data: [DONE]\n\n");
    expect(upstreamCancelled).toBe(true);
  });

  it("propagates client cancellation and aborts upstream fetch", async () => {
    let upstreamSignalAborted = false;
    const clientAbort = new AbortController();

    const adapter = createGroqAdapter(
      { apiKey: "gsk_mock_secret_value_999" },
      {
        fetchImpl: async (_input, init) => {
          init?.signal?.addEventListener("abort", () => {
            upstreamSignalAborted = true;
          });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"id":"c2","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'
                )
              );
            }
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
      }
    );

    const res = await adapter.chatCompletionStream(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "cancel" }], stream: true },
      { ...TEST_CONTEXT, signal: clientAbort.signal }
    );
    const reader = res.stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(upstreamSignalAborted).toBe(true);
  });

  it("normalizes HTTP 429, 5xx, 401 (redacted), pre-stream errors, timeout, and abort", async () => {
    const groqKey = "gsk_super_secret_should_never_leak";

    await expect(
      createGroqAdapter(
        { apiKey: groqKey },
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
              status: 429,
              headers: { "retry-after": "12" }
            })
        }
      ).chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ statusCode: 429, retryable: true, errorType: "rate_limit_error", retryAfterSeconds: 12 });

    await expect(
      createGroqAdapter(
        { apiKey: groqKey },
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: { message: "Upstream overloaded" } }), { status: 503 })
        }
      ).chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ statusCode: 502, retryable: true, errorType: "provider_error" });

    try {
      await createGroqAdapter(
        { apiKey: groqKey },
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: { message: `Invalid key ${groqKey}` } }), { status: 401 })
        }
      ).chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
        TEST_CONTEXT
      );
      throw new Error("Expected auth error");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderAdapterError);
      expect((err as ProviderAdapterError).statusCode).toBe(502);
      expect((err as ProviderAdapterError).message).not.toContain(groqKey);
    }

    await expect(
      createGroqAdapter(
        { apiKey: groqKey },
        {
          fetchImpl: async () =>
            createSseResponse(['data: {"error":{"message":"Quota exhausted","code":"rate_limit_exceeded"}}\n\n'])
        }
      ).chatCompletionStream(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: true },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ statusCode: 429, retryable: true, code: "rate_limit_exceeded" });

    await expect(
      createGroqAdapter(
        { apiKey: groqKey, timeoutMs: 25 },
        {
          fetchImpl: async (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            })
        }
      ).chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "slow" }], stream: false },
        TEST_CONTEXT
      )
    ).rejects.toMatchObject({ statusCode: 504, code: "provider_timeout", retryable: true });

    const controller = new AbortController();
    controller.abort();
    await expect(
      createGroqAdapter(
        { apiKey: groqKey },
        {
          fetchImpl: async (_input, init) => {
            if (init?.signal?.aborted) throw new Error("aborted");
            return new Response("{}");
          }
        }
      ).chatCompletion(
        { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "abort" }], stream: false },
        { ...TEST_CONTEXT, signal: controller.signal }
      )
    ).rejects.toMatchObject({ statusCode: 499, code: "client_cancelled", retryable: false });
  });

  it("emits [DONE] cleanly on EOF without marker and reports mid-stream errors without [DONE]", async () => {
    const noDoneRes = await createGroqAdapter(
      { apiKey: "gsk_mock_secret_value_999" },
      {
        fetchImpl: async () =>
          createSseResponse([
            'data: {"id":"c3","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
          ])
      }
    ).chatCompletionStream(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: true },
      TEST_CONTEXT
    );
    expect(await readStreamText(noDoneRes.stream)).toContain("data: [DONE]\n\n");

    const midErrRes = await createGroqAdapter(
      { apiKey: "gsk_mock_secret_value_999" },
      {
        fetchImpl: async () =>
          createSseResponse([
            'data: {"id":"c4","object":"chat.completion.chunk","created":1,"model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"part"},"finish_reason":null}]}\n\n',
            'data: {"error":{"message":"backend dropped","code":"stream_failed"}}\n\n'
          ])
      }
    ).chatCompletionStream(
      { model: GROQ_DEFAULT_MODEL, messages: [{ role: "user", content: "hi" }], stream: true },
      TEST_CONTEXT
    );
    const midErrText = await readStreamText(midErrRes.stream);
    expect(midErrText).toContain('"content":"part"');
    expect(midErrText).toContain('"code":"stream_failed"');
    expect(midErrText).not.toContain("[DONE]");
  });
});

describe("Cloudflare Workers AI REST adapter", () => {
  it("constructs account endpoint URL and applies enable_thinking=false only to GLM-4.7-Flash", () => {
    expect(buildCloudflareEndpointUrl("https://api.cloudflare.com/client/v4", "acct_123")).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct_123/ai/v1/chat/completions"
    );

    const adapter = createCloudflareWorkersAiAdapter({
      accountId: "acct_123",
      apiToken: "cf_mock_token_123456"
    });

    const glmBody = buildCloudflareRequestBody(
      { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "hello" }], max_completion_tokens: 150, stream: false },
      adapter.config
    );
    expect(glmBody.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(glmBody.max_tokens).toBe(150);

    const otherBody = buildCloudflareRequestBody(
      { model: "@cf/meta/llama-3.1-8b-instruct", messages: [{ role: "user", content: "hello" }], stream: false },
      adapter.config
    );
    expect(otherBody).not.toHaveProperty("chat_template_kwargs");
  });

  it("extracts token usage cleanly and keeps Neuron metadata separate", async () => {
    const adapter = createCloudflareWorkersAiAdapter(
      { accountId: "acct_xyz", apiToken: "cf_mock_token_999999" },
      {
        fetchImpl: async (input, init) => {
          expect(String(input)).toBe("https://api.cloudflare.com/client/v4/accounts/acct_xyz/ai/v1/chat/completions");
          expect(JSON.parse(String(init?.body)).chat_template_kwargs).toEqual({ enable_thinking: false });
          return new Response(
            JSON.stringify({
              id: "chatcmpl-cf-1",
              object: "chat.completion",
              created: 1_766_748_200,
              model: "@cf/zai-org/glm-4.7-flash",
              choices: [{ index: 0, message: { role: "assistant", content: "Hello from CF mock!" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, neurons: 4.5 }
            }),
            { status: 200, headers: { "content-type": "application/json", "cf-ray": "ray-test-1" } }
          );
        }
      }
    );
    const result = await adapter.chatCompletion(
      { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "hi" }], stream: false },
      TEST_CONTEXT
    );

    expect(result.data.usage).toEqual({ prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 });
    expect(result.data.usage).not.toHaveProperty("neurons");
    expect(result.meta.metering?.neurons).toBe(4.5);
    expect(result.meta.upstreamRequestId).toBe("ray-test-1");
  });

  it("reads header Neurons, supports tool calling, streaming, and redacts Cloudflare errors", async () => {
    const toolRes = await createCloudflareWorkersAiAdapter(
      { accountId: "acct_xyz", apiToken: "cf_mock_token_999999" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-cf-tool",
              object: "chat.completion",
              created: 1_766_748_201,
              model: "@cf/zai-org/glm-4.7-flash",
              choices: [{
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "cf_call_1", type: "function", function: { name: "calc", arguments: '{"x":2}' } }]
                },
                finish_reason: "tool_calls"
              }],
              usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 }
            }),
            { status: 200, headers: { "content-type": "application/json", "cf-ai-neurons": "1.25" } }
          )
      }
    ).chatCompletion(
      { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "calc" }], stream: false },
      TEST_CONTEXT
    );
    expect(toolRes.meta.metering?.neurons).toBe(1.25);
    expect(toolRes.data.choices[0]?.message.tool_calls?.[0]?.id).toBe("cf_call_1");

    const streamRes = await createCloudflareWorkersAiAdapter(
      { accountId: "acct_xyz", apiToken: "cf_mock_token_999999" },
      {
        fetchImpl: async () =>
          createSseResponse([
            'data: {"id":"cf-s1","object":"chat.completion.chunk","created":1,"model":"@cf/zai-org/glm-4.7-flash","choices":[{"index":0,"delta":{"content":"edge"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n"
          ])
      }
    ).chatCompletionStream(
      { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "stream" }], stream: true },
      TEST_CONTEXT
    );
    const text = await readStreamText(streamRes.stream);
    expect(text).toContain('"content":"edge"');
    expect(text).toContain("data: [DONE]\n\n");

    const token = "cf_secret_token_do_not_expose";
    try {
      await createCloudflareWorkersAiAdapter(
        { accountId: "acct_xyz", apiToken: token },
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: `Bad request with ${token}` }] }), { status: 500 })
        }
      ).chatCompletion(
        { model: CLOUDFLARE_DEFAULT_CHAT_MODEL, messages: [{ role: "user", content: "fail" }], stream: false },
        TEST_CONTEXT
      );
      throw new Error("Expected Cloudflare error");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderAdapterError);
      expect((err as ProviderAdapterError).statusCode).toBe(502);
      expect((err as ProviderAdapterError).message).not.toContain(token);
      expect((err as ProviderAdapterError).message).toContain("Bad request");
    }
  });
});
