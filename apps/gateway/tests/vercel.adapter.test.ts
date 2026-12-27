import { afterEach, describe, expect, it, vi } from "vitest";
import { EvalProvidersResponseSchema } from "@tomato-ai/contracts";
import { createVercelGatewayHandler } from "../src/vercel";
import { scheduleTracePersist } from "../src/observability/tracer";
import { createInMemoryTeamRepo } from "./in-memory-repo";
import { createVercelRefundAgentHandler } from "../../refund-agent/src/vercel";

const VERCEL_CTX_SYM = Symbol.for("@vercel/request-context");

describe("Vercel Node.js Function adapters (shared Hono runtime)", () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[VERCEL_CTX_SYM];
  });

  it("reads env bindings from process/getter, preserves SSE x-accel-buffering: no, and uses shared routing", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ rpmLimit: 60, budgetInr: 100 });
    const encoder = new TextEncoder();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: "chatcmpl-vc-1",
                object: "chat.completion.chunk",
                created: 1_766_752_000,
                model: "openai/gpt-oss-20b",
                choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
              })}\n\n`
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

    const handler = createVercelGatewayHandler(
      { teamRepository: repo, fetchImpl: fetchMock },
      () => ({
        ENVIRONMENT: "production",
        SERVICE_VERSION: "0.1.0",
        ENABLE_EVAL_ENDPOINTS: "true",
        GROQ_API_KEY: "gsk_mock_vercel_key_123456",
        CLOUDFLARE_ACCOUNT_ID: "acct-vc-mock",
        CLOUDFLARE_API_TOKEN: "cf_mock_vercel_token_123456",
        SEMANTIC_CACHE_ENABLED: "false"
      })
    );

    const provRes = await handler.fetch(new Request("https://tomato.vercel.app/api/eval/providers"));
    expect(provRes.status).toBe(200);
    expect(EvalProvidersResponseSchema.parse(await provRes.json())).toEqual({
      providers: ["groq", "cloudflare-workers-ai"]
    });

    const sseRes = await handler.fetch(
      new Request("https://tomato.vercel.app/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${team.apiKey}`
        },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "hello vercel" }]
        })
      })
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
    expect(await sseRes.text()).toContain("[DONE]");
  });

  it("delegates async trace persistence to Vercel request-context waitUntil when Cloudflare executionCtx is absent", async () => {
    const tracked: Promise<unknown>[] = [];
    const persistTrace = vi.fn(async () => {});
    (globalThis as Record<symbol, unknown>)[VERCEL_CTX_SYM] = {
      get: () => ({
        waitUntil: (p: Promise<unknown>) => {
          tracked.push(p);
        }
      })
    };

    scheduleTracePersist({
      getExecutionCtx: () => null,
      repo: { persistTrace } as never,
      payload: { trace: {} as never, events: [] }
    });

    expect(tracked).toHaveLength(1);
    await Promise.all(tracked);
    expect(persistTrace).toHaveBeenCalledTimes(1);
  });

  it("refund-agent Vercel adapter fails closed without HTTPS GATEWAY_BASE_URL and serves health when configured", async () => {
    const missing = createVercelRefundAgentHandler(() => ({}));
    expect((await missing.fetch(new Request("https://refund.vercel.app/health"))).status).toBe(503);

    const configured = createVercelRefundAgentHandler(() => ({
      GATEWAY_BASE_URL: "https://gateway.vercel.app"
    }));
    const ok = await configured.fetch(new Request("https://refund.vercel.app/health"));
    expect(ok.status).toBe(200);
  });
});
