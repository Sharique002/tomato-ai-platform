import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionResponseSchema,
  EvalProvidersResponseSchema,
  EvalTeamResponseSchema,
  HealthResponseSchema
} from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import { createInMemoryTeamRepo } from "./in-memory-repo";
import refundAgentWorker from "../../refund-agent/src/worker";

const EVAL_ENV = {
  ENVIRONMENT: "production",
  SERVICE_VERSION: "0.1.0",
  ENABLE_EVAL_ENDPOINTS: "true",
  EVAL_TEAM_RPM_LIMIT: "2",
  GROQ_API_KEY: "gsk_mock_eval_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-eval-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_eval_token_123456"
};

function okCompletion(model: string) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-comp-1",
      object: "chat.completion",
      created: 1_766_752_000,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "competition-ok" },
          finish_reason: "stop"
        }
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

describe("Competition contracts and release hardening", () => {
  it("reports accurate root/health status and security headers without wildcard CORS", async () => {
    const app = createApp();
    const rootRes = await app.request("/", {}, EVAL_ENV);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rootRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(rootRes.headers.get("access-control-allow-origin")).toBeNull();
    const rootJson = (await rootRes.json()) as { status: string; refundAgent: string };
    expect(rootJson.status).toBe("phase_09_release_ready");
    expect(rootJson.refundAgent).toContain("@tomato-ai/refund-agent");

    const healthRes = await app.request("/health", {}, EVAL_ENV);
    expect(healthRes.status).toBe(200);
    const health = HealthResponseSchema.parse(await healthRes.json());
    expect(health.capabilities.notImplemented).not.toContain("refund-resolution-agent");

    const dashRes = await app.request("/dashboard", {}, EVAL_ENV);
    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get("x-frame-options")).toBe("DENY");
    expect(dashRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("enforces exact evaluator contracts, body-size limits, rate limiting, and chaos fallback", async () => {
    const repo = createInMemoryTeamRepo();
    const seenProviders: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const model = String(JSON.parse(String(init?.body ?? "{}")).model ?? "unknown");
      seenProviders.push(url.includes("api.groq.com") ? "groq" : "cloudflare-workers-ai");
      return okCompletion(model);
    });
    const app = createApp({
      teamRepository: repo,
      fetchImpl: fetchMock,
      clock: () => 1_766_752_000_000
    });

    // 1. Exact provider list
    const provRes = await app.request("/api/eval/providers", {}, EVAL_ENV);
    expect(provRes.status).toBe(200);
    expect(EvalProvidersResponseSchema.parse(await provRes.json())).toEqual({
      providers: ["groq", "cloudflare-workers-ai"]
    });

    // 2. Oversized /api/eval/team body rejected with 413
    const bigEvalRes = await app.request(
      "/api/eval/team",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ pad: "x".repeat(20_000) })
      },
      EVAL_ENV
    );
    expect(bigEvalRes.status).toBe(413);
    expect(((await bigEvalRes.json()) as { error: { code: string } }).error.code).toBe(
      "payload_too_large"
    );

    // 3. Provision evaluation team -> exact { api_key: "tmt_..." }
    const teamRes = await app.request(
      "/api/eval/team",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ rpm: 60, budget_inr: 100, blocked_topics: ["politics"] })
      },
      EVAL_ENV
    );
    expect(teamRes.status).toBe(201);
    const teamJson = EvalTeamResponseSchema.parse(await teamRes.json());

    // 4. Third request from same IP inside same window triggers 429 eval_team_rate_limited
    const limitedRes = await app.request(
      "/api/eval/team",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ rpm: 60 })
      },
      EVAL_ENV
    );
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get("retry-after")).toBeTruthy();
    expect(((await limitedRes.json()) as { error: { code: string } }).error.code).toBe(
      "eval_team_rate_limited"
    );

    // 5. Returned key works immediately with model: "auto" + X-Tomato-Chaos fallback
    const chatRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamJson.api_key}`,
          "x-tomato-chaos": "fail-provider=groq"
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Ping from evaluator." }]
        })
      },
      EVAL_ENV
    );
    expect(chatRes.status).toBe(200);
    const completion = ChatCompletionResponseSchema.parse(await chatRes.json());
    expect(completion.choices[0]?.message.content).toBe("competition-ok");
    expect(chatRes.headers.get("x-tomato-provider")).toBe("cloudflare-workers-ai");
    expect(seenProviders).toEqual(["cloudflare-workers-ai"]);

    // 6. Reverse chaos direction also succeeds
    const revRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamJson.api_key}`,
          "x-tomato-chaos": "fail-provider=cloudflare-workers-ai"
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Reverse chaos ping." }]
        })
      },
      EVAL_ENV
    );
    expect(revRes.status).toBe(200);
    expect(revRes.headers.get("x-tomato-provider")).toBe("groq");

    // 7. Oversized /v1/chat/completions body rejected with 413 (both header & body checks)
    const bigHeaderRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamJson.api_key}`,
          "content-length": String(2 * 1024 * 1024)
        },
        body: "{}"
      },
      EVAL_ENV
    );
    expect(bigHeaderRes.status).toBe(413);

    const bigBodyRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teamJson.api_key}`
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "z".repeat(1_100_000) }]
        })
      },
      EVAL_ENV
    );
    expect(bigBodyRes.status).toBe(413);
    expect(((await bigBodyRes.json()) as { error: { code: string } }).error.code).toBe(
      "payload_too_large"
    );
  });

  it("refund-agent Worker entrypoint fails closed without HTTPS GATEWAY_BASE_URL and serves UI headers when configured", async () => {
    const missingRes = await refundAgentWorker.fetch(new Request("https://refund.example/health"), {});
    expect(missingRes.status).toBe(503);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe(
      "gateway_not_configured"
    );

    const httpRes = await refundAgentWorker.fetch(new Request("https://refund.example/health"), {
      GATEWAY_BASE_URL: "http://insecure.example"
    });
    expect(httpRes.status).toBe(503);

    const okHealth = await refundAgentWorker.fetch(new Request("https://refund.example/health"), {
      GATEWAY_BASE_URL: "https://gateway.example"
    });
    expect(okHealth.status).toBe(200);

    const uiRes = await refundAgentWorker.fetch(new Request("https://refund.example/"), {
      GATEWAY_BASE_URL: "https://gateway.example"
    });
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("x-frame-options")).toBe("DENY");
    expect(uiRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});
