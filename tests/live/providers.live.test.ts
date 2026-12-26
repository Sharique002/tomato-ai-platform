import { describe, expect, it } from "vitest";
import { ChatCompletionResponseSchema } from "@tomato-ai/contracts";
import { createApp } from "../../apps/gateway/src/app";

const liveEnabled = process.env.RUN_LIVE_PROVIDER_TESTS === "true";
const hasGroq = Boolean(process.env.GROQ_API_KEY);
const hasCloudflare = Boolean(
  process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN
);

describe.skipIf(!liveEnabled)("Opt-in live provider smoke tests", () => {
  const env = {
    ENVIRONMENT: "test",
    SERVICE_VERSION: "0.1.0",
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GROQ_MODEL: process.env.GROQ_MODEL,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_WORKERS_AI_MODEL: process.env.CLOUDFLARE_WORKERS_AI_MODEL
  };

  it.skipIf(!hasGroq)("Groq non-stream + stream smoke test", async () => {
    const app = createApp();
    const model = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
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
        headers: { "content-type": "application/json" },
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
  });

  it.skipIf(!hasCloudflare)("Cloudflare Workers AI non-stream + stream smoke test", async () => {
    const app = createApp();
    const model = process.env.CLOUDFLARE_WORKERS_AI_MODEL || "@cf/zai-org/glm-4.7-flash";
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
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
        headers: { "content-type": "application/json" },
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
  });
});
