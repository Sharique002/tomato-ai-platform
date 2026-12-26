import { describe, expect, it } from "vitest";
import {
  REFERENCE_CLOCK_ISO,
  RefundWorkflowStore,
  createRefundAgentApp
} from "../src";
import {
  createOfflineMockGatewayFetch,
  parseServerConfig,
  startRefundNodeServer
} from "../server.mjs";

describe("M8 local HTTP server runtime", () => {
  it("validates host, port, mode, and rejects direct Groq/Cloudflare gateway URLs", () => {
    expect(parseServerConfig({})).toEqual({
      host: "127.0.0.1",
      port: 8788,
      gatewayUrl: "http://127.0.0.1:8787",
      mode: "gateway"
    });
    expect(() => parseServerConfig({ REFUND_AGENT_PORT: "99999" })).toThrow(/REFUND_AGENT_PORT/);
    expect(() => parseServerConfig({ REFUND_AGENT_MODE: "invalid" })).toThrow(/REFUND_AGENT_MODE/);
    expect(() =>
      parseServerConfig({ TOMATO_GATEWAY_URL: "https://api.groq.com/openai/v1" })
    ).toThrow(/never Groq or Cloudflare/i);
    expect(() =>
      parseServerConfig({ TOMATO_GATEWAY_URL: "https://api.cloudflare.com/client/v4" })
    ).toThrow(/never Groq or Cloudflare/i);
  });

  it("serves /health, HTML demo UI, persists state across HTTP requests, and shuts down cleanly", async () => {
    const store = new RefundWorkflowStore();
    const app = createRefundAgentApp({
      gatewayBaseUrl: "http://127.0.0.1:8787",
      store,
      fetchImpl: createOfflineMockGatewayFetch(),
      nowIso: () => REFERENCE_CLOCK_ISO
    });
    const started = await startRefundNodeServer({
      app,
      config: {
        host: "127.0.0.1",
        port: 0,
        gatewayUrl: "http://127.0.0.1:8787",
        mode: "offline_mock"
      }
    });
    const baseUrl = `http://${started.host}:${started.port}`;
    const apiKey = "tmt_http_runtime_test_0000000000000001";

    try {
      // 1. /health reports runtime binding & explicit offline_mock mode
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        status: string;
        execution_mode: string;
        mocked_responses: boolean;
        port: number;
      };
      expect(health.status).toBe("ok");
      expect(health.execution_mode).toBe("offline_mock");
      expect(health.mocked_responses).toBe(true);
      expect(health.port).toBe(started.port);

      // 2. HTML demo UI route + CSP headers propagated over real HTTP
      const uiRes = await fetch(`${baseUrl}/`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("content-type")).toContain("text/html");
      expect(uiRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(uiRes.headers.get("cache-control")).toBe("no-store");
      expect(await uiRes.text()).toContain("Refund-Resolution Reference Agent");

      // 3. Fixture orders endpoint requires Bearer key
      expect((await fetch(`${baseUrl}/api/orders`)).status).toBe(401);
      const ordersRes = await fetch(`${baseUrl}/api/orders`, {
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(ordersRes.status).toBe(200);
      const ordersBody = (await ordersRes.json()) as { orders: Array<{ order_id: string }> };
      expect(ordersBody.orders.length).toBeGreaterThanOrEqual(10);

      // 4. Resolve -> store persists across HTTP requests -> approve -> verify updated state
      const resolveRes = await fetch(`${baseUrl}/api/refunds/resolve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          order_id: "ORD-1002",
          customer_message: "ORD-1002 ceramic mug arrived cracked.",
          evidence_provided: true
        })
      });
      expect(resolveRes.status).toBe(200);
      expect(resolveRes.headers.get("x-request-id")).toMatch(/^offline-mock-/);
      const resolved = (await resolveRes.json()) as {
        resolution: { refund_amount: number; explanation: string };
        draft: { draft_id: string; status: string };
        gateway_audit: { provider: string };
      };
      expect(resolved.resolution.refund_amount).toBe(850);
      expect(resolved.resolution.explanation).toContain("[OFFLINE MOCK");
      expect(resolved.gateway_audit.provider).toBe("offline-mock");
      expect(resolved.draft.status).toBe("pending_human_approval");

      const draftsBefore = (await (
        await fetch(`${baseUrl}/api/refunds/drafts`, {
          headers: { authorization: `Bearer ${apiKey}` }
        })
      ).json()) as { drafts: Array<{ draft_id: string; status: string }> };
      expect(draftsBefore.drafts).toHaveLength(1);
      expect(draftsBefore.drafts[0]?.status).toBe("pending_human_approval");

      const approveRes = await fetch(
        `${baseUrl}/api/refunds/drafts/${resolved.draft.draft_id}/approve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({ reviewer: "http-smoke-reviewer", note: "Approved in test" })
        }
      );
      expect(approveRes.status).toBe(200);
      expect(((await approveRes.json()) as { draft: { status: string } }).draft.status).toBe("approved");

      const draftsAfter = (await (
        await fetch(`${baseUrl}/api/refunds/drafts`, {
          headers: { authorization: `Bearer ${apiKey}` }
        })
      ).json()) as { drafts: Array<{ status: string; decided_by: string }> };
      expect(draftsAfter.drafts[0]?.status).toBe("approved");
      expect(draftsAfter.drafts[0]?.decided_by).toBe("http-smoke-reviewer");
    } finally {
      await started.close();
    }

    // 5. Server closed cleanly
    await expect(fetch(`${baseUrl}/health`)).rejects.toThrow();
  });

  it("fails closed with 503 gateway_unreachable and creates zero drafts when gateway is down", async () => {
    const store = new RefundWorkflowStore();
    const app = createRefundAgentApp({
      gatewayBaseUrl: "http://127.0.0.1:59999",
      store,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:59999");
      },
      nowIso: () => REFERENCE_CLOCK_ISO
    });
    const started = await startRefundNodeServer({
      app,
      config: {
        host: "127.0.0.1",
        port: 0,
        gatewayUrl: "http://127.0.0.1:59999",
        mode: "gateway"
      }
    });
    const baseUrl = `http://${started.host}:${started.port}`;
    const apiKey = "tmt_http_down_test_00000000000000002";

    try {
      const res = await fetch(`${baseUrl}/api/refunds/resolve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          order_id: "ORD-1002",
          customer_message: "ORD-1002 broken mug.",
          evidence_provided: true
        })
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("gateway_unreachable");

      // Zero unauthenticated drafts created while gateway is unreachable
      const draftsRes = (await (
        await fetch(`${baseUrl}/api/refunds/drafts`, {
          headers: { authorization: `Bearer ${apiKey}` }
        })
      ).json()) as { drafts: unknown[] };
      expect(draftsRes.drafts).toHaveLength(0);

      // Oversized payload with Content-Length MUST return HTTP 413 payload_too_large (never swallowed disconnect)
      const bigRes = await fetch(`${baseUrl}/api/refunds/resolve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: "x".repeat(1_100_000)
      });
      expect(bigRes.status).toBe(413);
      const bigBody = (await bigRes.json()) as { error: { code: string } };
      expect(bigBody.error.code).toBe("payload_too_large");

      // Chunked oversized payload (no Content-Length) MUST also return HTTP 413 payload_too_large
      const chunkBytes = new TextEncoder().encode("y".repeat(600_000));
      const chunkStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunkBytes);
          controller.enqueue(chunkBytes);
          controller.close();
        }
      });
      const chunkedRes = await fetch(`${baseUrl}/api/refunds/resolve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: chunkStream,
        // @ts-expect-error Node fetch supports duplex: "half" for streaming request bodies
        duplex: "half"
      });
      expect(chunkedRes.status).toBe(413);
      const chunkedBody = (await chunkedRes.json()) as { error: { code: string } };
      expect(chunkedBody.error.code).toBe("payload_too_large");

      // Server remains completely healthy after rejecting oversized payloads
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    } finally {
      await started.close();
    }
  });
});
