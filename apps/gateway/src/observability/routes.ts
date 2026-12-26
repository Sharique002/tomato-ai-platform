import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  DEFAULT_TRACE_PAGE_SIZE,
  MAX_OBSERVABILITY_WINDOW_DAYS,
  MAX_TRACE_PAGE_SIZE,
  SUPPORTED_PROVIDER_IDS,
  TraceCacheStatusSchema,
  TraceOutcomeSchema,
  createOpenAiError,
  type ProviderId
} from "@tomato-ai/contracts";
import {
  decodeTraceCursor,
  extractBearerToken,
  hashApiKey,
  timingSafeEqualHex,
  type ObservabilityFilter,
  type ObservabilityRepository
} from "@tomato-ai/db";
import type { GatewayBindings, GatewayHonoEnv } from "../env";
import { DASHBOARD_CSP, renderObservabilityDashboardHtml } from "./dashboard";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])-01$/;

export interface RegisterObservabilityRoutesOptions {
  app: Hono<GatewayHonoEnv>;
  authenticateRequest: (
    authHeader: string | undefined,
    env: GatewayBindings
  ) => Promise<
    | { ok: true; auth: { teamId: string; apiKeyId: string } }
    | { ok: false; status: ContentfulStatusCode; body: ReturnType<typeof createOpenAiError> }
  >;
  getObservabilityRepository: (env: GatewayBindings) => ObservabilityRepository | null;
  clock: () => number;
}

async function authenticateAdmin(
  authHeader: string | undefined,
  env: GatewayBindings
): Promise<
  | { ok: true }
  | { ok: false; status: ContentfulStatusCode; body: ReturnType<typeof createOpenAiError> }
> {
  const configured = env.TOMATO_ADMIN_API_KEY?.trim() ?? "";
  if (configured.length === 0) {
    return {
      ok: false,
      status: 503,
      body: createOpenAiError(
        "Platform admin observability endpoints are disabled (TOMATO_ADMIN_API_KEY is not configured).",
        "api_error",
        "admin_observability_disabled"
      )
    };
  }

  const bearer = extractBearerToken(authHeader);
  if (bearer.status === "missing") {
    return {
      ok: false,
      status: 401,
      body: createOpenAiError(
        "Missing Authorization Bearer admin API key.",
        "authentication_error",
        "missing_admin_api_key"
      )
    };
  }
  if (bearer.status === "malformed" || bearer.token.startsWith("tmt_")) {
    return {
      ok: false,
      status: 401,
      body: createOpenAiError(
        "Invalid platform admin API key.",
        "authentication_error",
        "invalid_admin_api_key"
      )
    };
  }

  const [expectedHash, providedHash] = await Promise.all([
    hashApiKey(configured),
    hashApiKey(bearer.token)
  ]);
  if (!timingSafeEqualHex(expectedHash, providedHash)) {
    return {
      ok: false,
      status: 401,
      body: createOpenAiError(
        "Invalid platform admin API key.",
        "authentication_error",
        "invalid_admin_api_key"
      )
    };
  }

  return { ok: true };
}

function parseObservabilityFilter(
  query: Record<string, string | undefined>,
  opts: { allowTeamFilter: boolean; nowMs: number }
): { ok: true; filter: ObservabilityFilter } | { ok: false; message: string; code: string; param: string } {
  const endMs = query.end ? Date.parse(query.end) : opts.nowMs;
  if (Number.isNaN(endMs)) {
    return { ok: false, message: "Invalid end ISO timestamp.", code: "invalid_query_filter", param: "end" };
  }
  const startMs = query.start ? Date.parse(query.start) : endMs - 86_400_000;
  if (Number.isNaN(startMs)) {
    return { ok: false, message: "Invalid start ISO timestamp.", code: "invalid_query_filter", param: "start" };
  }
  if (startMs > endMs) {
    return { ok: false, message: "start timestamp must be before or equal to end timestamp.", code: "invalid_query_filter", param: "start" };
  }
  if (endMs - startMs > MAX_OBSERVABILITY_WINDOW_DAYS * 86_400_000) {
    return {
      ok: false,
      message: `Query window cannot exceed ${MAX_OBSERVABILITY_WINDOW_DAYS} days.`,
      code: "invalid_query_filter",
      param: "start"
    };
  }

  const filter: ObservabilityFilter = {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    limit: DEFAULT_TRACE_PAGE_SIZE
  };

  if (query.provider && query.provider.trim().length > 0) {
    const prov = query.provider.trim();
    if (!(SUPPORTED_PROVIDER_IDS as readonly string[]).includes(prov)) {
      return { ok: false, message: "Unsupported provider filter.", code: "invalid_query_filter", param: "provider" };
    }
    filter.provider = prov as ProviderId;
  }

  if (query.model && query.model.trim().length > 0) {
    const model = query.model.trim();
    if (model.length > 128) {
      return { ok: false, message: "Model filter is too long.", code: "invalid_query_filter", param: "model" };
    }
    filter.model = model;
  }

  if (query.outcome && query.outcome.trim().length > 0) {
    const parsed = TraceOutcomeSchema.safeParse(query.outcome.trim());
    if (!parsed.success) {
      return { ok: false, message: "Invalid outcome filter.", code: "invalid_query_filter", param: "outcome" };
    }
    filter.outcome = parsed.data;
  }

  if (query.status_code && query.status_code.trim().length > 0) {
    const statusNum = Number(query.status_code.trim());
    if (!Number.isInteger(statusNum) || statusNum < 100 || statusNum > 599) {
      return { ok: false, message: "status_code must be an integer between 100 and 599.", code: "invalid_query_filter", param: "status_code" };
    }
    filter.statusCode = statusNum;
  }

  if (query.cache_status && query.cache_status.trim().length > 0) {
    const parsed = TraceCacheStatusSchema.safeParse(query.cache_status.trim().toUpperCase());
    if (!parsed.success) {
      return { ok: false, message: "cache_status must be HIT, MISS, or BYPASS.", code: "invalid_query_filter", param: "cache_status" };
    }
    filter.cacheStatus = parsed.data;
  }

  if (query.prompt_name && query.prompt_name.trim().length > 0) {
    const name = query.prompt_name.trim();
    if (name.length > 128) {
      return { ok: false, message: "prompt_name filter is too long.", code: "invalid_query_filter", param: "prompt_name" };
    }
    filter.promptName = name;
  }

  if (opts.allowTeamFilter && query.team_id && query.team_id.trim().length > 0) {
    const teamId = query.team_id.trim();
    if (!UUID_REGEX.test(teamId)) {
      return { ok: false, message: "team_id must be a valid UUID.", code: "invalid_query_filter", param: "team_id" };
    }
    filter.teamId = teamId;
  }

  if (query.limit && query.limit.trim().length > 0) {
    const limitNum = Number(query.limit.trim());
    if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > MAX_TRACE_PAGE_SIZE) {
      return {
        ok: false,
        message: `limit must be an integer between 1 and ${MAX_TRACE_PAGE_SIZE}.`,
        code: "invalid_query_filter",
        param: "limit"
      };
    }
    filter.limit = limitNum;
  }

  if (query.cursor && query.cursor.trim().length > 0) {
    const decoded = decodeTraceCursor(query.cursor.trim());
    if (!decoded) {
      return { ok: false, message: "Invalid pagination cursor.", code: "invalid_cursor", param: "cursor" };
    }
    filter.cursorStartedAt = decoded.startedAt;
    filter.cursorId = decoded.id;
  }

  return { ok: true, filter };
}

function parseOptionalPeriod(raw: string | undefined): { ok: true; period?: string } | { ok: false } {
  if (!raw || raw.trim().length === 0) return { ok: true };
  const trimmed = raw.trim();
  if (!PERIOD_REGEX.test(trimmed)) return { ok: false };
  return { ok: true, period: trimmed };
}

export function registerObservabilityRoutes({
  app,
  authenticateRequest,
  getObservabilityRepository,
  clock
}: RegisterObservabilityRoutesOptions): void {
  const html = renderObservabilityDashboardHtml();

  app.get("/dashboard", (c) => {
    c.header("content-security-policy", DASHBOARD_CSP);
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    c.header("x-frame-options", "DENY");
    c.header("referrer-policy", "no-referrer");
    return c.html(html, 200);
  });

  const requireTeamAndRepo = async (
    authHeader: string | undefined,
    env: GatewayBindings
  ) => {
    const auth = await authenticateRequest(authHeader, env);
    if (!auth.ok) return { ok: false as const, status: auth.status, body: auth.body };
    const repo = getObservabilityRepository(env);
    if (!repo) {
      return {
        ok: false as const,
        status: 503 as ContentfulStatusCode,
        body: createOpenAiError(
          "Database is not configured for observability.",
          "api_error",
          "database_not_configured"
        )
      };
    }
    return { ok: true as const, teamId: auth.auth.teamId, repo };
  };

  const requireAdminAndRepo = async (
    authHeader: string | undefined,
    env: GatewayBindings
  ) => {
    const admin = await authenticateAdmin(authHeader, env);
    if (!admin.ok) return { ok: false as const, status: admin.status, body: admin.body };
    const repo = getObservabilityRepository(env);
    if (!repo) {
      return {
        ok: false as const,
        status: 503 as ContentfulStatusCode,
        body: createOpenAiError(
          "Database is not configured for observability.",
          "api_error",
          "database_not_configured"
        )
      };
    }
    return { ok: true as const, repo };
  };

  // --- Team-scoped observability routes ---

  app.get("/api/observability/overview", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const overview = await guard.repo.getTeamOverview(guard.teamId, parsed.filter);
      return c.json(overview, 200);
    } catch {
      return c.json(createOpenAiError("Observability overview query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/observability/timeseries", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const series = await guard.repo.getTeamTimeseries(guard.teamId, parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, ...series }, 200);
    } catch {
      return c.json(createOpenAiError("Observability timeseries query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/observability/providers", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const providers = await guard.repo.getTeamProviders(guard.teamId, parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, providers }, 200);
    } catch {
      return c.json(createOpenAiError("Provider metrics query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/observability/models", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const models = await guard.repo.getTeamModels(guard.teamId, parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, models }, 200);
    } catch {
      return c.json(createOpenAiError("Model metrics query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/observability/budget", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const periodParsed = parseOptionalPeriod(c.req.query("period"));
    if (!periodParsed.ok) {
      return c.json(createOpenAiError("period must be YYYY-MM-01.", "invalid_request_error", "invalid_query_filter", "period"), 400);
    }
    try {
      const budget = await guard.repo.getTeamBudgetStatus(guard.teamId, periodParsed.period);
      if (!budget) {
        return c.json(createOpenAiError("Team budget record not found.", "not_found_error", "team_not_found"), 404);
      }
      return c.json(budget, 200);
    } catch {
      return c.json(createOpenAiError("Budget status query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/traces", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const page = await guard.repo.listTeamTraces(guard.teamId, parsed.filter);
      return c.json(page, 200);
    } catch {
      return c.json(createOpenAiError("Trace list query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/traces/:trace_id", async (c) => {
    const guard = await requireTeamAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const traceId = c.req.param("trace_id");
    if (!UUID_REGEX.test(traceId)) {
      return c.json(createOpenAiError("trace_id must be a valid UUID.", "invalid_request_error", "invalid_trace_id", "trace_id"), 400);
    }
    try {
      const detail = await guard.repo.getTeamTraceDetail(guard.teamId, traceId);
      if (!detail) {
        return c.json(createOpenAiError("Trace was not found.", "not_found_error", "trace_not_found"), 404);
      }
      return c.json(detail, 200);
    } catch {
      return c.json(createOpenAiError("Trace detail query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  // --- Platform-admin observability routes (separate TOMATO_ADMIN_API_KEY) ---

  app.get("/api/admin/observability/overview", async (c) => {
    const guard = await requireAdminAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const overview = await guard.repo.getAdminOverview(parsed.filter);
      return c.json(overview, 200);
    } catch {
      return c.json(createOpenAiError("Admin observability overview failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/admin/observability/teams", async (c) => {
    const guard = await requireAdminAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    const periodParsed = parseOptionalPeriod(c.req.query("period"));
    if (!periodParsed.ok) {
      return c.json(createOpenAiError("period must be YYYY-MM-01.", "invalid_request_error", "invalid_query_filter", "period"), 400);
    }
    try {
      const teams = await guard.repo.getAdminTeams(periodParsed.period, parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, teams }, 200);
    } catch {
      return c.json(createOpenAiError("Admin team metrics query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/admin/observability/providers", async (c) => {
    const guard = await requireAdminAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const providers = await guard.repo.getAdminProviders(parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, providers }, 200);
    } catch {
      return c.json(createOpenAiError("Admin provider metrics query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/admin/observability/models", async (c) => {
    const guard = await requireAdminAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: false, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const models = await guard.repo.getAdminModels(parsed.filter);
      return c.json({ window_start: parsed.filter.startIso, window_end: parsed.filter.endIso, models }, 200);
    } catch {
      return c.json(createOpenAiError("Admin model metrics query failed.", "api_error", "observability_backend_error"), 500);
    }
  });

  app.get("/api/admin/traces", async (c) => {
    const guard = await requireAdminAndRepo(c.req.header("authorization"), c.env ?? {});
    if (!guard.ok) return c.json(guard.body, guard.status);
    const parsed = parseObservabilityFilter(c.req.query(), { allowTeamFilter: true, nowMs: clock() });
    if (!parsed.ok) {
      return c.json(createOpenAiError(parsed.message, "invalid_request_error", parsed.code, parsed.param), 400);
    }
    try {
      const page = await guard.repo.listAdminTraces(parsed.filter);
      return c.json(page, 200);
    } catch {
      return c.json(createOpenAiError("Admin trace list query failed.", "api_error", "observability_backend_error"), 500);
    }
  });
}
