import { createOpenAiError } from "@tomato-ai/contracts";
import { createRefundAgentApp } from "./app";

export interface RefundAgentWorkerEnv {
  GATEWAY_BASE_URL?: string;
  ALLOW_HTTP_GATEWAY?: string;
  TOMATO_GATEWAY?: { fetch: typeof fetch };
}

const appCache = new Map<string, ReturnType<typeof createRefundAgentApp>>();

function normalizeGatewayBaseUrl(env: RefundAgentWorkerEnv): string | null {
  const raw = env.GATEWAY_BASE_URL?.trim();
  if (!raw) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const allowHttp = env.ALLOW_HTTP_GATEWAY === "true";
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    return null;
  }
  return raw.replace(/\/+$/, "");
}

function getAppForGateway(
  gatewayBaseUrl: string,
  gatewayFetch?: typeof fetch
) {
  const cacheKey = `${gatewayBaseUrl}::${gatewayFetch ? "service" : "public"}`;
  let cached = appCache.get(cacheKey);

  if (!cached) {
    cached = createRefundAgentApp({
      gatewayBaseUrl,
      fetchImpl: gatewayFetch ?? fetch
    });
    appCache.set(cacheKey, cached);
  }

  return cached;
}

export default {
  async fetch(request: Request, env: RefundAgentWorkerEnv = {}): Promise<Response> {
    const gatewayBaseUrl = normalizeGatewayBaseUrl(env);
    if (!gatewayBaseUrl) {
      return new Response(
        JSON.stringify(
          createOpenAiError(
            "Refund agent gateway is not configured. Set GATEWAY_BASE_URL to the deployed HTTPS Tomato AI Gateway URL.",
            "api_error",
            "gateway_not_configured"
          )
        ),
        {
          status: 503,
          headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer"
          }
        }
      );
    }

    const gatewayFetch = env.TOMATO_GATEWAY?.fetch.bind(env.TOMATO_GATEWAY);
    return getAppForGateway(gatewayBaseUrl, gatewayFetch).fetch(request);
  }
};
