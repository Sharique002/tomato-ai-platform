import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  RefundApprovalRequestSchema,
  RefundResolveRequestSchema,
  createOpenAiError
} from "@tomato-ai/contracts";
import { deriveTeamScopeKey, runRefundResolutionWorkflow } from "./agent";
import { DEMO_UI_CSP, renderRefundDemoHtml } from "./demo-ui";
import { FIXTURE_ORDERS } from "./fixtures";
import { TomatoGatewayClient } from "./gateway-client";
import { RefundWorkflowStore } from "./store";
import { DraftApprovalError, approve_refund_draft } from "./tools";

export interface RefundAgentAppOptions {
  readonly gatewayBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly store?: RefundWorkflowStore;
  readonly nowIso?: () => string;
}

function extractBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer (\S+)$/i.exec(authHeader.trim());
  return m?.[1] ?? null;
}

function asStatus(status: number): ContentfulStatusCode {
  if (
    status === 200 ||
    status === 201 ||
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503
  ) {
    return status;
  }
  return 502;
}

export function createRefundAgentApp(options: RefundAgentAppOptions) {
  const app = new Hono();
  const gatewayClient = new TomatoGatewayClient({
    baseUrl: options.gatewayBaseUrl,
    fetchImpl: options.fetchImpl
  });
  const store = options.store ?? new RefundWorkflowStore();
  const demoHtml = renderRefundDemoHtml();

  app.get("/", (c) => {
    c.header("content-security-policy", DEMO_UI_CSP);
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    c.header("x-frame-options", "DENY");
    c.header("referrer-policy", "no-referrer");
    return c.html(demoHtml, 200);
  });

  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      service: "tomato-refund-reference-agent",
      milestone: "M8",
      gateway_base_url: options.gatewayBaseUrl,
      direct_provider_access: false,
      simulated_only: true
    });
  });

  const requireTeamKey = async (authHeader: string | undefined) => {
    const token = extractBearer(authHeader);
    if (!token) return null;
    const teamScopeKey = await deriveTeamScopeKey(token);
    return { token, teamScopeKey };
  };

  app.get("/api/orders", async (c) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }
    return c.json({ orders: FIXTURE_ORDERS }, 200);
  });

  app.post("/api/refunds/resolve", async (c) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        createOpenAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400
      );
    }

    const parsed = RefundResolveRequestSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json(
        createOpenAiError(issue?.message ?? "Invalid refund request.", "invalid_request_error", "schema_validation_failed"),
        400
      );
    }

    const result = await runRefundResolutionWorkflow({
      gatewayClient,
      store,
      apiKey: auth.token,
      teamScopeKey: auth.teamScopeKey,
      request: parsed.data,
      nowIso: options.nowIso?.()
    });

    if (!result.ok) {
      if (result.request_id) c.header("x-request-id", result.request_id);
      return c.json(
        createOpenAiError(result.error_message, "api_error", result.error_code),
        asStatus(result.status)
      );
    }
    if (result.gateway_audit.request_id) {
      c.header("x-request-id", result.gateway_audit.request_id);
    }
    return c.json(result, 200);
  });

  app.get("/api/refunds/tickets", async (c) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }
    return c.json({ tickets: store.listTickets(auth.teamScopeKey) }, 200);
  });

  app.get("/api/refunds/drafts", async (c) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }
    return c.json({ drafts: store.listDrafts(auth.teamScopeKey) }, 200);
  });

  const handleDecision = async (
    c: Context,
    decision: "approve" | "reject"
  ) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        createOpenAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400
      );
    }
    const parsed = RefundApprovalRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        createOpenAiError(parsed.error.issues[0]?.message ?? "Invalid approval payload.", "invalid_request_error", "schema_validation_failed"),
        400
      );
    }
    try {
      const updated = approve_refund_draft(store, {
        teamScopeKey: auth.teamScopeKey,
        draftId: c.req.param("draft_id") ?? "",
        decision,
        reviewer: parsed.data.reviewer,
        note: parsed.data.note,
        nowIso: options.nowIso?.()
      });
      return c.json({ draft: updated, simulated: true }, 200);
    } catch (err) {
      if (err instanceof DraftApprovalError) {
        const status = err.code === "draft_not_found" ? 404 : err.code === "draft_already_decided" ? 409 : 400;
        return c.json(createOpenAiError(err.message, "invalid_request_error", err.code), status);
      }
      throw err;
    }
  };

  app.post("/api/refunds/drafts/:draft_id/approve", (c) => handleDecision(c, "approve"));
  app.post("/api/refunds/drafts/:draft_id/reject", (c) => handleDecision(c, "reject"));

  app.get("/api/observability/summary", async (c) => {
    const auth = await requireTeamKey(c.req.header("authorization"));
    if (!auth) {
      return c.json(
        createOpenAiError("Missing Authorization Bearer team API key.", "authentication_error", "missing_api_key"),
        401
      );
    }
    const obs = await gatewayClient.getObservabilityOverview(auth.token);
    return c.json(obs.body as Record<string, unknown>, asStatus(obs.status));
  });

  return app;
}
