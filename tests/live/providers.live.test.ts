import { describe, expect, it } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalTeamResponseSchema
} from "@tomato-ai/contracts";
import { createApp } from "../../apps/gateway/src/app";

const liveEnabled = process.env.RUN_LIVE_PROVIDER_TESTS === "true";
const hasGroq = Boolean(process.env.GROQ_API_KEY);
const hasCloudflare = Boolean(
  process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN
);
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!liveEnabled || !hasDatabase)(
  "Opt-in live authenticated gateway smoke tests",
  () => {
    const env = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.1.0",
      ENABLE_EVAL_ENDPOINTS: "true",
      DATABASE_URL: process.env.DATABASE_URL,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      GROQ_MODEL: process.env.GROQ_MODEL,
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_WORKERS_AI_MODEL: process.env.CLOUDFLARE_WORKERS_AI_MODEL
    };

    async function provisionKey(app: ReturnType<typeof createApp>): Promise<string> {
      const res = await app.request(
        "/api/eval/team",
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
        env
      );
      expect(res.status).toBe(201);
      return EvalTeamResponseSchema.parse(await res.json()).api_key;
    }

    it.skipIf(!hasGroq)("Groq via gateway: non-stream + stream + tool call", async () => {
      const app = createApp();
      const apiKey = await provisionKey(app);
      const model = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      };

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Reply with the single word: OK" }],
            max_completion_tokens: 64
          })
        },
        env
      );
      expect(res.status).toBe(200);
      expect(ChatCompletionResponseSchema.safeParse(await res.json()).success).toBe(true);

      const streamRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            stream: true,
            messages: [{ role: "user", content: "Reply with OK" }],
            max_completion_tokens: 64
          })
        },
        env
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
      expect(await streamRes.text()).toContain("[DONE]");

      const toolRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Call get_ping with target='gateway'." }],
            tools: [
              {
                type: "function",
                function: {
                  name: "get_ping",
                  parameters: {
                    type: "object",
                    properties: { target: { type: "string" } },
                    required: ["target"]
                  }
                }
              }
            ],
            tool_choice: { type: "function", function: { name: "get_ping" } },
            max_completion_tokens: 128
          })
        },
        env
      );
      expect(toolRes.status).toBe(200);
      const toolJson = ChatCompletionResponseSchema.parse(await toolRes.json());
      expect(toolJson.choices[0]?.message.tool_calls?.length).toBeGreaterThan(0);
    });

    it.skipIf(!hasCloudflare)("Cloudflare Workers AI via gateway: non-stream + stream + tool call", async () => {
      const app = createApp();
      const apiKey = await provisionKey(app);
      const model = process.env.CLOUDFLARE_WORKERS_AI_MODEL || "@cf/zai-org/glm-4.7-flash";
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      };

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Reply with the single word: OK" }],
            max_completion_tokens: 64
          })
        },
        env
      );
      expect(res.status).toBe(200);
      expect(ChatCompletionResponseSchema.safeParse(await res.json()).success).toBe(true);

      const streamRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            stream: true,
            messages: [{ role: "user", content: "Reply with OK" }],
            max_completion_tokens: 64
          })
        },
        env
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
      expect(await streamRes.text()).toContain("[DONE]");

      const toolRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Call get_ping with target='edge'." }],
            tools: [
              {
                type: "function",
                function: {
                  name: "get_ping",
                  parameters: {
                    type: "object",
                    properties: { target: { type: "string" } },
                    required: ["target"]
                  }
                }
              }
            ],
            tool_choice: { type: "function", function: { name: "get_ping" } },
            max_completion_tokens: 128
          })
        },
        env
      );
      expect(toolRes.status).toBe(200);
      const toolJson = ChatCompletionResponseSchema.parse(await toolRes.json());
      expect(toolJson.choices[0]?.message.tool_calls?.length).toBeGreaterThan(0);
    });
  }
);
