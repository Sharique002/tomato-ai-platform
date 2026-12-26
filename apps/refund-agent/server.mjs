import http from "node:http";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB safety cap

export function parseServerConfig(env = process.env) {
  const host = (env.REFUND_AGENT_HOST || "127.0.0.1").trim();
  if (host.length === 0) {
    throw new Error("REFUND_AGENT_HOST must be a non-empty hostname or IP address.");
  }

  const portRaw = env.REFUND_AGENT_PORT ?? "8788";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid REFUND_AGENT_PORT "${portRaw}". Expected an integer between 0 and 65535.`);
  }

  const gatewayUrl = (env.TOMATO_GATEWAY_URL || "http://127.0.0.1:8787").trim().replace(/\/+$/, "");
  let parsedUrl;
  try {
    parsedUrl = new URL(gatewayUrl);
  } catch {
    throw new Error(`Invalid TOMATO_GATEWAY_URL "${gatewayUrl}". Expected a valid HTTP(S) URL.`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid TOMATO_GATEWAY_URL protocol "${parsedUrl.protocol}". Use http: or https:.`);
  }
  if (/api\.groq\.com/i.test(parsedUrl.hostname) || /api\.cloudflare\.com/i.test(parsedUrl.hostname)) {
    throw new Error(
      "REFUND_AGENT must target the Tomato AI gateway, never Groq or Cloudflare provider APIs directly."
    );
  }

  const mode = (env.REFUND_AGENT_MODE || "gateway").trim().toLowerCase();
  if (mode !== "gateway" && mode !== "offline_mock") {
    throw new Error(`Invalid REFUND_AGENT_MODE "${mode}". Expected "gateway" or "offline_mock".`);
  }

  return { host, port, gatewayUrl, mode };
}

/**
 * Explicitly labeled opt-in offline mock gateway responder for local zero-cost UI demos.
 * Never claims to be a real LLM response.
 */
export function createOfflineMockGatewayFetch() {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/observability/overview") {
      return new Response(
        JSON.stringify({
          mode: "offline_mock",
          note: "Mocked response — start the local Tomato AI gateway for real M7 observability metrics."
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-tomato-demo-mode": "offline_mock",
            "x-tomato-provider": "offline-mock"
          }
        }
      );
    }

    const req = JSON.parse(String(init?.body ?? "{}")) ?? {};
    const userMsg = req.messages?.find((m) => m.role === "user")?.content ?? "";
    const jsonIdx = userMsg.indexOf("{");
    let parsed = { ticket_id: "TKT-MOCK", deterministic_facts: {} };
    if (jsonIdx >= 0) {
      try {
        parsed = JSON.parse(userMsg.slice(jsonIdx));
      } catch {
        // Keep safe defaults if mock input was not JSON-delimited.
      }
    }
    const facts = parsed.deterministic_facts ?? {};
    const resolutionJson = {
      ticket_id: parsed.ticket_id,
      order_id: facts.order_id ?? null,
      resolution: facts.resolution,
      eligibility: facts.eligibility,
      refund_amount: facts.refund_amount,
      currency: "INR",
      policy_reference: facts.policy_reference,
      explanation: `[OFFLINE MOCK — not a real LLM response] ${String(facts.reason ?? "Processed using deterministic policy rules.")}`,
      requires_human_approval: facts.requires_human_approval,
      next_action: facts.next_action
    };

    return new Response(
      JSON.stringify({
        id: "chatcmpl_offline_mock",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "offline-mock-deterministic",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify(resolutionJson) },
            finish_reason: "stop"
          }
        ]
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-request-id": `offline-mock-${Date.now()}`,
          "x-tomato-provider": "offline-mock",
          "x-tomato-model": "offline-mock-deterministic",
          "x-tomato-cache": "BYPASS",
          "x-tomato-routing-mode": "offline_mock",
          "x-tomato-schema-validated": "true",
          "x-tomato-repair-attempts": "0",
          "x-tomato-demo-mode": "offline_mock"
        }
      }
    );
  };
}

function readBodyWithLimit(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const failTooLarge = () => {
      if (settled) return;
      settled = true;
      // Pause (do NOT destroy the socket!) so the server can cleanly flush HTTP 413.
      req.pause();
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      reject(Object.assign(new Error("Request body exceeds 1 MiB limit."), { code: "payload_too_large" }));
    };

    const declaredLength = req.headers["content-length"];
    if (typeof declaredLength === "string") {
      const parsedLen = Number(declaredLength);
      if (Number.isFinite(parsedLen) && parsedLen > limitBytes) {
        failTooLarge();
        return;
      }
    }

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        failTooLarge();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function formatHostForUrl(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function sendPayloadTooLarge(res, req) {
  const body = JSON.stringify({
    error: {
      message: "Request body exceeds 1 MiB limit.",
      type: "invalid_request_error",
      code: "payload_too_large",
      param: null
    }
  });
  if (!res.headersSent) {
    res.statusCode = 413;
    res.setHeader("content-type", "application/json");
    res.setHeader("content-length", String(Buffer.byteLength(body)));
    res.setHeader("connection", "close");
  }
  res.end(body, () => {
    // Allow brief drain so client receives HTTP 413 reliably before closing unread stream.
    req.resume();
    req.on("error", () => {});
  });
}

export function createRefundNodeServer({ app, config }) {
  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      const reqUrl = new URL(req.url || "/", `http://${formatHostForUrl(config.host)}:${config.port || 8788}`);

      // Enrich /health response with active local runtime mode while preserving core payload.
      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const item of val) headers.append(key, item);
        } else {
          headers.set(key, val);
        }
      }

      let bodyBytes;
      if (method !== "GET" && method !== "HEAD") {
        bodyBytes = await readBodyWithLimit(req, MAX_BODY_BYTES);
      }

      const webReq = new Request(reqUrl.toString(), {
        method,
        headers,
        body: bodyBytes && bodyBytes.length > 0 ? bodyBytes : undefined
      });

      const webRes = await app.fetch(webReq);
      let payload = Buffer.from(await webRes.arrayBuffer());

      if (reqUrl.pathname === "/health" && webRes.status === 200) {
        try {
          const parsed = JSON.parse(payload.toString("utf8"));
          payload = Buffer.from(
            JSON.stringify({
              ...parsed,
              execution_mode: config.mode,
              mocked_responses: config.mode === "offline_mock",
              host: config.host,
              port: server.address() && typeof server.address() === "object" ? server.address().port : config.port
            })
          );
        } catch {
          // Leave payload untouched if unexpected.
        }
      }

      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === "content-length") return;
        res.setHeader(key, value);
      });
      res.setHeader("content-length", String(payload.length));
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(payload);
    } catch (err) {
      if (err && err.code === "payload_too_large") {
        sendPayloadTooLarge(res, req);
        return;
      }
      const body = JSON.stringify({
        error: {
          message: "Internal server error.",
          type: "api_error",
          code: "internal_error",
          param: null
        }
      });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.setHeader("content-length", String(Buffer.byteLength(body)));
      }
      res.end(body);
    }
  });

  return server;
}

export async function startRefundNodeServer(options = {}) {
  const config = options.config ?? parseServerConfig(options.env ?? process.env);
  let app = options.app;
  if (!app) {
    const mod = await import("./dist/index.mjs");
    const store = options.store ?? new mod.RefundWorkflowStore();
    const fetchImpl =
      options.fetchImpl ??
      (config.mode === "offline_mock" ? createOfflineMockGatewayFetch() : globalThis.fetch);
    app = mod.createRefundAgentApp({
      gatewayBaseUrl: config.gatewayUrl,
      store,
      fetchImpl
    });
  }

  const server = createRefundNodeServer({ app, config });
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : config.port;
  const close = () =>
    new Promise((resolve, reject) => {
      server.closeIdleConnections?.();
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

  return { server, host: config.host, port: actualPort, config, close };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  let started = null;
  try {
    started = await startRefundNodeServer();
    console.log(
      `Tomato AI Refund-Resolution Reference Agent listening on http://${started.host}:${started.port} ` +
        `(mode=${started.config.mode}, gateway=${started.config.gatewayUrl})`
    );
    if (started.config.mode === "offline_mock") {
      console.log(
        "Notice: REFUND_AGENT_MODE=offline_mock is active. Responses are explicitly mocked and do NOT call a real LLM."
      );
    }
  } catch (err) {
    const msg = err && err.code === "EADDRINUSE"
      ? `Port ${process.env.REFUND_AGENT_PORT ?? "8788"} is already in use. Set REFUND_AGENT_PORT to another free port.`
      : err instanceof Error
        ? err.message
        : String(err);
    console.error(`Startup failed: ${msg}`);
    process.exit(1);
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown || !started) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down refund-agent server cleanly...`);
    try {
      await started.close();
      console.log("Refund-agent server stopped cleanly.");
      process.exit(0);
    } catch (err) {
      console.error("Error during graceful shutdown:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
