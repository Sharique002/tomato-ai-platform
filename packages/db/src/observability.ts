import type {
  AdminTeamMetric,
  ObservabilityBudgetStatus,
  ObservabilityModelMetric,
  ObservabilityOverview,
  ObservabilityProviderMetric,
  ObservabilityTimeseriesPoint,
  PricingCoverage,
  ProviderId,
  RequestTraceSummary,
  TraceCacheStatus,
  TraceEvent,
  TraceEventType,
  TraceOutcome
} from "@tomato-ai/contracts";
import { MAX_TRACE_EVENTS_PER_TRACE, MAX_TRACE_PAGE_SIZE, DEFAULT_TRACE_PAGE_SIZE } from "@tomato-ai/contracts";
import { createPgClientRunner, withTenantTransaction, type DbRunner } from "./client";

export interface ObservabilityFilter {
  startIso: string;
  endIso: string;
  provider?: ProviderId;
  model?: string;
  outcome?: TraceOutcome;
  statusCode?: number;
  cacheStatus?: TraceCacheStatus;
  promptName?: string;
  teamId?: string;
  cursorStartedAt?: string;
  cursorId?: string;
  limit?: number;
}

export interface RequestTraceRecordInput {
  id: string;
  teamId: string;
  requestId: string;
  apiKeyId: string | null;
  method: string;
  route: string;
  statusCode: number;
  outcome: TraceOutcome;
  environment: string;
  serviceVersion: string;
  requestedModel: string | null;
  resolvedModel: string | null;
  provider: ProviderId | null;
  routingMode: "explicit" | "team_policy" | null;
  routingPolicy: string | null;
  fallbackCount: number;
  retryCount: number;
  cacheStatus: TraceCacheStatus | null;
  isStream: boolean;
  isSynthetic: boolean;
  latencyMs: number;
  providerDurationMs: number | null;
  timeToFirstDataMs: number | null;
  promptName: string | null;
  promptVersion: number | null;
  evalRunId: string | null;
  usageAvailable: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  providerMetering: Record<string, unknown> | null;
  accountingOutcome: string | null;
  errorCode: string | null;
  startedAt: string;
  completedAt: string;
}

export interface TraceEventRecordInput {
  id: string;
  teamId: string;
  traceId: string;
  sequence: number;
  eventType: TraceEventType;
  provider: ProviderId | null;
  model: string | null;
  durationMs: number | null;
  metadata: Record<string, unknown>;
}

export interface PersistTraceInput {
  trace: RequestTraceRecordInput;
  events: readonly TraceEventRecordInput[];
}

export interface ObservabilityRepository {
  persistTrace(input: PersistTraceInput): Promise<void>;
  getTeamOverview(teamId: string, filter: ObservabilityFilter): Promise<ObservabilityOverview>;
  getTeamTimeseries(
    teamId: string,
    filter: ObservabilityFilter
  ): Promise<{ bucket_unit: "hour" | "day"; points: ObservabilityTimeseriesPoint[] }>;
  getTeamProviders(
    teamId: string,
    filter: ObservabilityFilter
  ): Promise<ObservabilityProviderMetric[]>;
  getTeamModels(
    teamId: string,
    filter: ObservabilityFilter
  ): Promise<ObservabilityModelMetric[]>;
  getTeamBudgetStatus(
    teamId: string,
    periodStart?: string
  ): Promise<ObservabilityBudgetStatus | null>;
  listTeamTraces(
    teamId: string,
    filter: ObservabilityFilter
  ): Promise<{ traces: RequestTraceSummary[]; next_cursor: string | null }>;
  getTeamTraceDetail(
    teamId: string,
    traceId: string
  ): Promise<{ trace: RequestTraceSummary; events: TraceEvent[] } | null>;
  getAdminOverview(filter: ObservabilityFilter): Promise<ObservabilityOverview>;
  getAdminTeams(periodStart?: string, filter?: ObservabilityFilter): Promise<AdminTeamMetric[]>;
  getAdminProviders(filter: ObservabilityFilter): Promise<ObservabilityProviderMetric[]>;
  getAdminModels(filter: ObservabilityFilter): Promise<ObservabilityModelMetric[]>;
  listAdminTraces(
    filter: ObservabilityFilter
  ): Promise<{ traces: RequestTraceSummary[]; next_cursor: string | null }>;
}

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

function toPct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 10000) / 100;
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return new Date(String(v)).toISOString();
}

function toDateStr(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function toInr6(v: unknown): string {
  return toNum(v, 0).toFixed(6);
}

function computePricingCoverage(
  reportedCount: number,
  pricedReportedCount: number
): { coverage: PricingCoverage; priced: number; unpriced: number } {
  const reported = Math.max(0, reportedCount);
  const priced = Math.max(0, Math.min(pricedReportedCount, reported));
  const unpriced = reported - priced;
  const coverage: PricingCoverage =
    priced === 0 ? "unavailable" : priced === reported ? "complete" : "partial";
  return { coverage, priced, unpriced };
}

export function currentUtcPeriodStart(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export function encodeTraceCursor(startedAt: string, id: string): string {
  return btoa(`${startedAt}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeTraceCursor(
  cursor: string
): { startedAt: string; id: string } | null {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const raw = atob(padded + "=".repeat(padLen));
    const idx = raw.lastIndexOf("|");
    if (idx <= 0) return null;
    const startedAt = raw.slice(0, idx);
    const id = raw.slice(idx + 1);
    if (Number.isNaN(Date.parse(startedAt))) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return null;
    }
    return { startedAt, id };
  } catch {
    return null;
  }
}

function clampLimit(raw?: number): number {
  if (raw === undefined || !Number.isInteger(raw)) return DEFAULT_TRACE_PAGE_SIZE;
  return Math.min(Math.max(raw, 1), MAX_TRACE_PAGE_SIZE);
}

function mapTraceRow(r: Record<string, unknown>): RequestTraceSummary {
  return {
    id: String(r.id),
    team_id: String(r.team_id),
    request_id: String(r.request_id),
    api_key_id: r.api_key_id ? String(r.api_key_id) : null,
    method: String(r.method),
    route: String(r.route),
    status_code: toNum(r.status_code),
    outcome: String(r.outcome) as TraceOutcome,
    environment: String(r.environment),
    service_version: String(r.service_version),
    requested_model: r.requested_model ? String(r.requested_model) : null,
    resolved_model: r.resolved_model ? String(r.resolved_model) : null,
    provider: r.provider ? (String(r.provider) as ProviderId) : null,
    routing_mode: r.routing_mode
      ? (String(r.routing_mode) as "explicit" | "team_policy")
      : null,
    routing_policy: r.routing_policy ? String(r.routing_policy) : null,
    fallback_count: toNum(r.fallback_count),
    retry_count: toNum(r.retry_count),
    cache_status: r.cache_status ? (String(r.cache_status) as TraceCacheStatus) : null,
    is_stream: Boolean(r.is_stream),
    is_synthetic: Boolean(r.is_synthetic),
    latency_ms: Math.round(toNum(r.latency_ms) * 1000) / 1000,
    provider_duration_ms: toNullableNum(r.provider_duration_ms),
    time_to_first_data_ms: toNullableNum(r.time_to_first_data_ms),
    prompt_name: r.prompt_name ? String(r.prompt_name) : null,
    prompt_version:
      r.prompt_version !== null && r.prompt_version !== undefined
        ? toNum(r.prompt_version)
        : null,
    eval_run_id: r.eval_run_id ? String(r.eval_run_id) : null,
    usage_available: Boolean(r.usage_available),
    input_tokens:
      r.input_tokens !== null && r.input_tokens !== undefined ? toNum(r.input_tokens) : null,
    output_tokens:
      r.output_tokens !== null && r.output_tokens !== undefined ? toNum(r.output_tokens) : null,
    total_tokens:
      r.total_tokens !== null && r.total_tokens !== undefined ? toNum(r.total_tokens) : null,
    provider_metering:
      r.provider_metering && typeof r.provider_metering === "object"
        ? (r.provider_metering as Record<string, unknown>)
        : null,
    accounting_outcome: r.accounting_outcome ? String(r.accounting_outcome) : null,
    error_code: r.error_code ? String(r.error_code) : null,
    started_at: toIso(r.started_at),
    completed_at: toIso(r.completed_at),
    created_at: toIso(r.created_at)
  };
}

function mapEventRow(r: Record<string, unknown>): TraceEvent {
  return {
    id: String(r.id),
    team_id: String(r.team_id),
    trace_id: String(r.trace_id),
    sequence: toNum(r.sequence),
    event_type: String(r.event_type) as TraceEventType,
    provider: r.provider ? (String(r.provider) as ProviderId) : null,
    model: r.model ? String(r.model) : null,
    duration_ms: toNullableNum(r.duration_ms),
    metadata:
      r.metadata && typeof r.metadata === "object"
        ? (r.metadata as Record<string, unknown>)
        : {},
    created_at: toIso(r.created_at)
  };
}

function buildOverviewFromRow(
  row: Record<string, unknown> | undefined,
  statusDist: Record<string, number>,
  filter: ObservabilityFilter
): ObservabilityOverview {
  const total = toNum(row?.total_requests);
  const ok = toNum(row?.successful_requests);
  const failed = toNum(row?.failed_requests);
  const hits = toNum(row?.cache_hits);
  const misses = toNum(row?.cache_misses);
  const bypasses = toNum(row?.cache_bypasses);
  const retryReq = toNum(row?.retry_requests);
  const fallbackReq = toNum(row?.fallback_requests);
  const windowMinutes = Math.max(
    1,
    (Date.parse(filter.endIso) - Date.parse(filter.startIso)) / 60_000
  );
  const cov = computePricingCoverage(
    toNum(row?.reported_count),
    toNum(row?.priced_reported_count)
  );
  const isComplete = cov.coverage === "complete";
  return {
    window_start: filter.startIso,
    window_end: filter.endIso,
    total_requests: total,
    successful_requests: ok,
    failed_requests: failed,
    success_rate_pct: toPct(ok, total),
    error_rate_pct: toPct(failed, total),
    requests_per_minute: Math.round((total / windowMinutes) * 100) / 100,
    avg_latency_ms: toNullableNum(row?.avg_latency_ms),
    p50_latency_ms: toNullableNum(row?.p50_latency_ms),
    p95_latency_ms: toNullableNum(row?.p95_latency_ms),
    avg_ttfd_ms: toNullableNum(row?.avg_ttfd_ms),
    retry_rate_pct: toPct(retryReq, total),
    fallback_rate_pct: toPct(fallbackReq, total),
    cache_hits: hits,
    cache_misses: misses,
    cache_bypasses: bypasses,
    cache_hit_rate_pct: toPct(hits, hits + misses),
    rate_limit_rejections: toNum(row?.rate_limit_rejections),
    budget_rejections: toNum(row?.budget_rejections),
    usage_unavailable_count: toNum(row?.usage_unavailable_count),
    input_tokens: toNum(row?.input_tokens),
    output_tokens: toNum(row?.output_tokens),
    total_tokens: toNum(row?.total_tokens),
    status_distribution: statusDist,
    estimated_spend_inr: isComplete ? toInr6(row?.estimated_spend_inr) : null,
    cost_is_estimate: isComplete,
    pricing_coverage: cov.coverage,
    priced_reported_count: cov.priced,
    unpriced_reported_count: cov.unpriced,
    consistency: "eventually_consistent_async"
  };
}

function mapProviderMetricRow(r: Record<string, unknown>): ObservabilityProviderMetric {
  const total = toNum(r.total_requests);
  const failed = toNum(r.failed_requests);
  const cov = computePricingCoverage(
    toNum(r.reported_count),
    toNum(r.priced_reported_count)
  );
  const isComplete = cov.coverage === "complete";
  return {
    provider: String(r.provider),
    total_requests: total,
    successful_requests: toNum(r.successful_requests),
    failed_requests: failed,
    error_rate_pct: toPct(failed, total),
    retry_count: toNum(r.retry_count),
    fallback_count: toNum(r.fallback_count),
    avg_latency_ms: toNullableNum(r.avg_latency_ms),
    p50_latency_ms: toNullableNum(r.p50_latency_ms),
    p95_latency_ms: toNullableNum(r.p95_latency_ms),
    input_tokens: toNum(r.input_tokens),
    output_tokens: toNum(r.output_tokens),
    total_tokens: toNum(r.total_tokens),
    estimated_cost_inr: isComplete ? toInr6(r.estimated_cost_inr) : null,
    cost_is_estimate: isComplete,
    pricing_coverage: cov.coverage,
    priced_reported_count: cov.priced,
    unpriced_reported_count: cov.unpriced
  };
}

function buildTeamWhere(
  teamId: string,
  filter: ObservabilityFilter,
  tableAlias = ""
): { clause: string; params: unknown[] } {
  const pfx = tableAlias ? `${tableAlias}.` : "";
  const conditions: string[] = [
    `${pfx}team_id = $1::uuid`,
    `${pfx}is_synthetic = FALSE`,
    `${pfx}started_at >= $2::timestamptz`,
    `${pfx}started_at <= $3::timestamptz`
  ];
  const params: unknown[] = [teamId, filter.startIso, filter.endIso];

  if (filter.provider) {
    params.push(filter.provider);
    conditions.push(`${pfx}provider = $${params.length}::text`);
  }
  if (filter.model) {
    params.push(filter.model);
    conditions.push(`${pfx}resolved_model = $${params.length}::text`);
  }
  if (filter.outcome) {
    params.push(filter.outcome);
    conditions.push(`${pfx}outcome = $${params.length}::text`);
  }
  if (filter.statusCode !== undefined) {
    params.push(filter.statusCode);
    conditions.push(`${pfx}status_code = $${params.length}::integer`);
  }
  if (filter.cacheStatus) {
    params.push(filter.cacheStatus);
    conditions.push(`${pfx}cache_status = $${params.length}::text`);
  }
  if (filter.promptName) {
    params.push(filter.promptName);
    conditions.push(`${pfx}prompt_name = $${params.length}::text`);
  }

  return { clause: conditions.join(" AND "), params };
}

export function createObservabilityRepository(run: DbRunner): ObservabilityRepository {
  return {
    async persistTrace({ trace, events }) {
      const boundedEvents = events.slice(0, MAX_TRACE_EVENTS_PER_TRACE);
      await run((client) =>
        withTenantTransaction(client, trace.teamId, async (tx) => {
          await tx.query(
            `INSERT INTO request_traces (
              id, team_id, request_id, api_key_id, method, route, status_code, outcome,
              environment, service_version, requested_model, resolved_model, provider,
              routing_mode, routing_policy, fallback_count, retry_count, cache_status,
              is_stream, is_synthetic, latency_ms, provider_duration_ms, time_to_first_data_ms,
              prompt_name, prompt_version, eval_run_id, usage_available, input_tokens,
              output_tokens, total_tokens, provider_metering, accounting_outcome,
              error_code, started_at, completed_at
            ) VALUES (
              $1::uuid, $2::uuid, $3::text, $4::uuid, $5::text, $6::text, $7::integer, $8::text,
              $9::text, $10::text, $11::text, $12::text, $13::text,
              $14::text, $15::text, $16::integer, $17::integer, $18::text,
              $19::boolean, $20::boolean, $21::numeric, $22::numeric, $23::numeric,
              $24::text, $25::integer, $26::uuid, $27::boolean, $28::integer,
              $29::integer, $30::integer, $31::jsonb, $32::text,
              $33::text, $34::timestamptz, $35::timestamptz
            )`,
            [
              trace.id,
              trace.teamId,
              trace.requestId,
              trace.apiKeyId,
              trace.method,
              trace.route,
              trace.statusCode,
              trace.outcome,
              trace.environment,
              trace.serviceVersion,
              trace.requestedModel,
              trace.resolvedModel,
              trace.provider,
              trace.routingMode,
              trace.routingPolicy,
              trace.fallbackCount,
              trace.retryCount,
              trace.cacheStatus,
              trace.isStream,
              trace.isSynthetic,
              trace.latencyMs,
              trace.providerDurationMs,
              trace.timeToFirstDataMs,
              trace.promptName,
              trace.promptVersion,
              trace.evalRunId,
              trace.usageAvailable,
              trace.inputTokens,
              trace.outputTokens,
              trace.totalTokens,
              trace.providerMetering ? JSON.stringify(trace.providerMetering) : null,
              trace.accountingOutcome,
              trace.errorCode,
              trace.startedAt,
              trace.completedAt
            ]
          );

          if (boundedEvents.length > 0) {
            const valuesSql: string[] = [];
            const params: unknown[] = [];
            for (const ev of boundedEvents) {
              const base = params.length;
              valuesSql.push(
                `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::integer, $${base + 5}::text, $${base + 6}::text, $${base + 7}::text, $${base + 8}::numeric, $${base + 9}::jsonb)`
              );
              params.push(
                ev.id,
                ev.teamId,
                ev.traceId,
                ev.sequence,
                ev.eventType,
                ev.provider,
                ev.model,
                ev.durationMs,
                JSON.stringify(ev.metadata ?? {})
              );
            }
            await tx.query(
              `INSERT INTO trace_events (
                id, team_id, trace_id, sequence, event_type, provider, model, duration_ms, metadata
              ) VALUES ${valuesSql.join(", ")}`,
              params
            );
          }
        })
      );
    },

    async getTeamOverview(teamId, filter) {
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const where = buildTeamWhere(teamId, filter);
          const ledgerConds: string[] = [
            "team_id = $1::uuid",
            "created_at >= $2::timestamptz",
            "created_at <= $3::timestamptz"
          ];
          const ledgerParams: unknown[] = [teamId, filter.startIso, filter.endIso];
          if (filter.provider) {
            ledgerParams.push(filter.provider);
            ledgerConds.push(`provider = $${ledgerParams.length}::text`);
          }
          if (filter.model) {
            ledgerParams.push(filter.model);
            ledgerConds.push(`model = $${ledgerParams.length}::text`);
          }

          const aggRes = await tx.query(
            `SELECT
              COUNT(*)::bigint AS total_requests,
              COUNT(*) FILTER (WHERE outcome = 'success')::bigint AS successful_requests,
              COUNT(*) FILTER (WHERE outcome <> 'success')::bigint AS failed_requests,
              AVG(latency_ms)::double precision AS avg_latency_ms,
              PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY latency_ms)::double precision AS p50_latency_ms,
              PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms)::double precision AS p95_latency_ms,
              AVG(time_to_first_data_ms) FILTER (WHERE time_to_first_data_ms IS NOT NULL)::double precision AS avg_ttfd_ms,
              COUNT(*) FILTER (WHERE retry_count > 0)::bigint AS retry_requests,
              COUNT(*) FILTER (WHERE fallback_count > 0)::bigint AS fallback_requests,
              COUNT(*) FILTER (WHERE cache_status = 'HIT')::bigint AS cache_hits,
              COUNT(*) FILTER (WHERE cache_status = 'MISS')::bigint AS cache_misses,
              COUNT(*) FILTER (WHERE cache_status = 'BYPASS')::bigint AS cache_bypasses,
              COUNT(*) FILTER (WHERE outcome = 'rate_limited')::bigint AS rate_limit_rejections,
              COUNT(*) FILTER (WHERE outcome = 'budget_exceeded')::bigint AS budget_rejections,
              COUNT(*) FILTER (WHERE usage_available = FALSE AND outcome = 'success' AND cache_status IS DISTINCT FROM 'HIT')::bigint AS usage_unavailable_count,
              COALESCE(SUM(input_tokens) FILTER (WHERE usage_available = TRUE), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens) FILTER (WHERE usage_available = TRUE), 0)::bigint AS output_tokens,
              COALESCE(SUM(total_tokens) FILTER (WHERE usage_available = TRUE), 0)::bigint AS total_tokens
             FROM request_traces
             WHERE ${where.clause}`,
            where.params
          );

          const spendRes = await tx.query(
            `SELECT
              COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS estimated_spend_inr,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count
             FROM usage_ledger
             WHERE ${ledgerConds.join(" AND ")}`,
            ledgerParams
          );

          const statusRes = await tx.query(
            `SELECT status_code::text AS code, COUNT(*)::bigint AS cnt
               FROM request_traces
              WHERE ${where.clause}
              GROUP BY status_code
              ORDER BY status_code`,
            where.params
          );

          const statusDist: Record<string, number> = {};
          for (const row of statusRes.rows) {
            statusDist[String(row.code)] = toNum(row.cnt);
          }

          const merged = {
            ...(aggRes.rows[0] ?? {}),
            estimated_spend_inr: spendRes.rows[0]?.estimated_spend_inr,
            reported_count: spendRes.rows[0]?.reported_count,
            priced_reported_count: spendRes.rows[0]?.priced_reported_count
          };
          return buildOverviewFromRow(merged, statusDist, filter);
        })
      );
    },

    async getTeamTimeseries(teamId, filter) {
      const windowMs = Date.parse(filter.endIso) - Date.parse(filter.startIso);
      const bucketUnit: "hour" | "day" = windowMs <= 2 * 86_400_000 ? "hour" : "day";
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const where = buildTeamWhere(teamId, filter);
          const bucketParamIdx = where.params.length + 1;
          const res = await tx.query(
            `SELECT
              (date_trunc($${bucketParamIdx}::text, started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
              COUNT(*)::bigint AS total_requests,
              COUNT(*) FILTER (WHERE outcome = 'success')::bigint AS successful_requests,
              COUNT(*) FILTER (WHERE outcome <> 'success')::bigint AS failed_requests,
              PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY latency_ms)::double precision AS p50_latency_ms,
              PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms)::double precision AS p95_latency_ms
             FROM request_traces
             WHERE ${where.clause}
             GROUP BY 1
             ORDER BY 1 ASC`,
            [...where.params, bucketUnit]
          );
          const points: ObservabilityTimeseriesPoint[] = res.rows.map((r) => {
            const total = toNum(r.total_requests);
            const failed = toNum(r.failed_requests);
            return {
              bucket_start: toIso(r.bucket_start),
              total_requests: total,
              successful_requests: toNum(r.successful_requests),
              failed_requests: failed,
              error_rate_pct: toPct(failed, total),
              p50_latency_ms: toNullableNum(r.p50_latency_ms),
              p95_latency_ms: toNullableNum(r.p95_latency_ms)
            };
          });
          return { bucket_unit: bucketUnit, points };
        })
      );
    },

    async getTeamProviders(teamId, filter) {
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query(
            `WITH trace_agg AS (
              SELECT
                rt.provider,
                COUNT(*)::bigint AS total_requests,
                COUNT(*) FILTER (WHERE rt.outcome = 'success')::bigint AS successful_requests,
                COUNT(*) FILTER (WHERE rt.outcome <> 'success')::bigint AS failed_requests,
                COALESCE(SUM(rt.retry_count), 0)::bigint AS retry_count,
                COALESCE(SUM(rt.fallback_count), 0)::bigint AS fallback_count,
                AVG(rt.latency_ms)::double precision AS avg_latency_ms,
                PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p50_latency_ms,
                PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p95_latency_ms,
                COALESCE(SUM(rt.input_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS input_tokens,
                COALESCE(SUM(rt.output_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS output_tokens,
                COALESCE(SUM(rt.total_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS total_tokens
              FROM request_traces rt
              WHERE rt.team_id = $1::uuid
                AND rt.is_synthetic = FALSE
                AND rt.provider IS NOT NULL
                AND rt.started_at >= $2::timestamptz
                AND rt.started_at <= $3::timestamptz
                AND ($4::text IS NULL OR rt.provider = $4::text)
                AND ($5::text IS NULL OR rt.resolved_model = $5::text)
              GROUP BY rt.provider
            ),
            cost_agg AS (
              SELECT
                provider,
                COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
                COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
                COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count
              FROM usage_ledger
              WHERE team_id = $1::uuid
                AND provider IS NOT NULL
                AND created_at >= $2::timestamptz
                AND created_at <= $3::timestamptz
                AND ($4::text IS NULL OR provider = $4::text)
                AND ($5::text IS NULL OR model = $5::text)
              GROUP BY provider
            )
            SELECT
              ta.*,
              COALESCE(ca.est_cost, 0)::numeric(14,6) AS estimated_cost_inr,
              COALESCE(ca.reported_count, 0)::bigint AS reported_count,
              COALESCE(ca.priced_reported_count, 0)::bigint AS priced_reported_count
            FROM trace_agg ta
            LEFT JOIN cost_agg ca ON ca.provider = ta.provider
            ORDER BY ta.total_requests DESC`,
            [
              teamId,
              filter.startIso,
              filter.endIso,
              filter.provider ?? null,
              filter.model ?? null
            ]
          );
          return res.rows.map(mapProviderMetricRow);
        })
      );
    },

    async getTeamModels(teamId, filter) {
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query(
            `WITH trace_agg AS (
              SELECT
                rt.provider,
                rt.resolved_model AS model,
                COUNT(*)::bigint AS total_requests,
                COUNT(*) FILTER (WHERE rt.outcome = 'success')::bigint AS successful_requests,
                COUNT(*) FILTER (WHERE rt.outcome <> 'success')::bigint AS failed_requests,
                COALESCE(SUM(rt.retry_count), 0)::bigint AS retry_count,
                COALESCE(SUM(rt.fallback_count), 0)::bigint AS fallback_count,
                AVG(rt.latency_ms)::double precision AS avg_latency_ms,
                PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p50_latency_ms,
                PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p95_latency_ms,
                COALESCE(SUM(rt.input_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS input_tokens,
                COALESCE(SUM(rt.output_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS output_tokens,
                COALESCE(SUM(rt.total_tokens) FILTER (WHERE rt.usage_available = TRUE), 0)::bigint AS total_tokens
              FROM request_traces rt
              WHERE rt.team_id = $1::uuid
                AND rt.is_synthetic = FALSE
                AND rt.provider IS NOT NULL
                AND rt.resolved_model IS NOT NULL
                AND rt.started_at >= $2::timestamptz
                AND rt.started_at <= $3::timestamptz
                AND ($4::text IS NULL OR rt.provider = $4::text)
                AND ($5::text IS NULL OR rt.resolved_model = $5::text)
              GROUP BY rt.provider, rt.resolved_model
            ),
            cost_agg AS (
              SELECT
                provider,
                model,
                COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
                COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
                COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count
              FROM usage_ledger
              WHERE team_id = $1::uuid
                AND provider IS NOT NULL
                AND model IS NOT NULL
                AND created_at >= $2::timestamptz
                AND created_at <= $3::timestamptz
                AND ($4::text IS NULL OR provider = $4::text)
                AND ($5::text IS NULL OR model = $5::text)
              GROUP BY provider, model
            )
            SELECT
              ta.*,
              COALESCE(ca.est_cost, 0)::numeric(14,6) AS estimated_cost_inr,
              COALESCE(ca.reported_count, 0)::bigint AS reported_count,
              COALESCE(ca.priced_reported_count, 0)::bigint AS priced_reported_count
            FROM trace_agg ta
            LEFT JOIN cost_agg ca ON ca.provider = ta.provider AND ca.model = ta.model
            ORDER BY ta.total_requests DESC
            LIMIT 100`,
            [
              teamId,
              filter.startIso,
              filter.endIso,
              filter.provider ?? null,
              filter.model ?? null
            ]
          );
          return res.rows.map((r) => ({
            ...mapProviderMetricRow(r),
            model: String(r.model)
          }));
        })
      );
    },

    async getTeamBudgetStatus(teamId, periodStartInput) {
      const periodStart = periodStartInput ?? currentUtcPeriodStart();
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const teamRes = await tx.query(
            `SELECT id, token_budget, budget_inr FROM teams WHERE id = $1::uuid`,
            [teamId]
          );
          const teamRow = teamRes.rows[0];
          if (!teamRow) return null;

          const periodRes = await tx.query(
            `SELECT
              tokens_used,
              estimated_tokens_used,
              tokens_reserved,
              spend_inr,
              estimated_spend_inr,
              spend_reserved_inr
             FROM team_usage_periods
             WHERE team_id = $1::uuid AND period_start = $2::date`,
            [teamId, periodStart]
          );
          const pRow = periodRes.rows[0];

          const flagRes = await tx.query(
            `SELECT
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count
               FROM usage_ledger
              WHERE team_id = $1::uuid AND period_start = $2::date`,
            [teamId, periodStart]
          );
          const teamCov = computePricingCoverage(
            toNum(flagRes.rows[0]?.reported_count),
            toNum(flagRes.rows[0]?.priced_reported_count)
          );
          const pricingAvailable = teamCov.coverage === "complete";

          const byProviderRes = await tx.query(
            `SELECT
              provider,
              COUNT(*)::bigint AS requests,
              COALESCE(SUM(total_tokens) FILTER (WHERE accounting_source = 'provider_reported'), 0)::bigint AS provider_reported_tokens,
              COALESCE(SUM(estimated_tokens) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::bigint AS estimated_tokens,
              COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count,
              COALESCE(SUM(estimated_usage_cost_inr) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::numeric(14,6) AS res_est_cost
             FROM usage_ledger
             WHERE team_id = $1::uuid AND period_start = $2::date AND provider IS NOT NULL
             GROUP BY provider
             ORDER BY requests DESC`,
            [teamId, periodStart]
          );

          const byModelRes = await tx.query(
            `SELECT
              provider,
              model,
              COUNT(*)::bigint AS requests,
              COALESCE(SUM(total_tokens) FILTER (WHERE accounting_source = 'provider_reported'), 0)::bigint AS provider_reported_tokens,
              COALESCE(SUM(estimated_tokens) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::bigint AS estimated_tokens,
              COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count,
              COALESCE(SUM(estimated_usage_cost_inr) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::numeric(14,6) AS res_est_cost
             FROM usage_ledger
             WHERE team_id = $1::uuid AND period_start = $2::date AND provider IS NOT NULL AND model IS NOT NULL
             GROUP BY provider, model
             ORDER BY requests DESC
             LIMIT 100`,
            [teamId, periodStart]
          );

          const dailyRes = await tx.query(
            `SELECT
              date_trunc('day', created_at AT TIME ZONE 'UTC')::date AS day,
              COALESCE(SUM(total_tokens) FILTER (WHERE accounting_source = 'provider_reported'), 0)::bigint AS provider_reported_tokens,
              COALESCE(SUM(estimated_tokens) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::bigint AS estimated_tokens,
              COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_count,
              COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_reported_count,
              COALESCE(SUM(estimated_usage_cost_inr) FILTER (WHERE accounting_source = 'reservation_estimate'), 0)::numeric(14,6) AS res_est_cost
             FROM usage_ledger
             WHERE team_id = $1::uuid AND period_start = $2::date
             GROUP BY 1
             ORDER BY 1 ASC`,
            [teamId, periodStart]
          );

          const tokenBudget = toNum(teamRow.token_budget);
          const reportedTokens = toNum(pRow?.tokens_used);
          const estTokens = toNum(pRow?.estimated_tokens_used);
          const reservedTokens = toNum(pRow?.tokens_reserved);
          const budgetInrNum = toNum(teamRow.budget_inr);
          const reportedSpendNum = toNum(pRow?.spend_inr);
          const resEstSpendNum = toNum(pRow?.estimated_spend_inr);
          const reservedSpendNum = toNum(pRow?.spend_reserved_inr);

          return {
            team_id: String(teamRow.id),
            period_start: periodStart,
            token_budget: tokenBudget,
            tokens_used_provider_reported: reportedTokens,
            tokens_used_estimated: estTokens,
            tokens_reserved: reservedTokens,
            token_utilization_pct:
              tokenBudget > 0
                ? Math.round(((reportedTokens + estTokens + reservedTokens) / tokenBudget) * 10000) / 100
                : 0,
            budget_inr: budgetInrNum.toFixed(4),
            spend_inr_estimated_from_reported: pricingAvailable
              ? reportedSpendNum.toFixed(6)
              : null,
            spend_inr_reservation_estimate: resEstSpendNum.toFixed(6),
            spend_inr_reserved: reservedSpendNum.toFixed(6),
            spend_utilization_pct:
              teamCov.unpriced > 0
                ? null
                : budgetInrNum > 0
                  ? Math.round(((reportedSpendNum + resEstSpendNum + reservedSpendNum) / budgetInrNum) * 10000) / 100
                  : 0,
            pricing_available: pricingAvailable,
            pricing_coverage: teamCov.coverage,
            priced_reported_count: teamCov.priced,
            unpriced_reported_count: teamCov.unpriced,
            cost_is_estimate: true,
            by_provider: byProviderRes.rows.map((r) => {
              const pCov = computePricingCoverage(toNum(r.reported_count), toNum(r.priced_reported_count));
              return {
                provider: String(r.provider),
                requests: toNum(r.requests),
                provider_reported_tokens: toNum(r.provider_reported_tokens),
                estimated_tokens: toNum(r.estimated_tokens),
                estimated_cost_inr: pCov.coverage === "complete" ? toInr6(r.est_cost) : null,
                pricing_coverage: pCov.coverage,
                unpriced_reported_count: pCov.unpriced,
                reservation_estimate_inr: toInr6(r.res_est_cost)
              };
            }),
            by_model: byModelRes.rows.map((r) => {
              const mCov = computePricingCoverage(toNum(r.reported_count), toNum(r.priced_reported_count));
              return {
                provider: String(r.provider),
                model: String(r.model),
                requests: toNum(r.requests),
                provider_reported_tokens: toNum(r.provider_reported_tokens),
                estimated_tokens: toNum(r.estimated_tokens),
                estimated_cost_inr: mCov.coverage === "complete" ? toInr6(r.est_cost) : null,
                pricing_coverage: mCov.coverage,
                unpriced_reported_count: mCov.unpriced,
                reservation_estimate_inr: toInr6(r.res_est_cost)
              };
            }),
            daily_spend: dailyRes.rows.map((r) => {
              const dCov = computePricingCoverage(toNum(r.reported_count), toNum(r.priced_reported_count));
              return {
                day: toDateStr(r.day),
                provider_reported_tokens: toNum(r.provider_reported_tokens),
                estimated_tokens: toNum(r.estimated_tokens),
                estimated_cost_inr: dCov.coverage === "complete" ? toInr6(r.est_cost) : null,
                pricing_coverage: dCov.coverage,
                unpriced_reported_count: dCov.unpriced,
                reservation_estimate_inr: toInr6(r.res_est_cost)
              };
            })
          };
        })
      );
    },

    async listTeamTraces(teamId, filter) {
      const limit = clampLimit(filter.limit);
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const where = buildTeamWhere(teamId, filter);
          const params = [...where.params];
          let cursorClause = "";
          if (filter.cursorStartedAt && filter.cursorId) {
            params.push(filter.cursorStartedAt, filter.cursorId);
            cursorClause = `AND (started_at < $${params.length - 1}::timestamptz OR (started_at = $${params.length - 1}::timestamptz AND id < $${params.length}::uuid))`;
          }
          params.push(limit + 1);
          const res = await tx.query(
            `SELECT *
               FROM request_traces
              WHERE ${where.clause} ${cursorClause}
              ORDER BY started_at DESC, id DESC
              LIMIT $${params.length}::integer`,
            params
          );
          const hasMore = res.rows.length > limit;
          const slice = hasMore ? res.rows.slice(0, limit) : res.rows;
          const traces = slice.map(mapTraceRow);
          const last = hasMore ? traces[traces.length - 1] : undefined;
          return {
            traces,
            next_cursor: last ? encodeTraceCursor(last.started_at, last.id) : null
          };
        })
      );
    },

    async getTeamTraceDetail(teamId, traceId) {
      return run((client) =>
        withTenantTransaction(client, teamId, async (tx) => {
          const traceRes = await tx.query(
            `SELECT * FROM request_traces WHERE team_id = $1::uuid AND id = $2::uuid`,
            [teamId, traceId]
          );
          const traceRow = traceRes.rows[0];
          if (!traceRow) return null;

          const eventsRes = await tx.query(
            `SELECT *
               FROM trace_events
              WHERE team_id = $1::uuid AND trace_id = $2::uuid
              ORDER BY sequence ASC`,
            [teamId, traceId]
          );
          return {
            trace: mapTraceRow(traceRow),
            events: eventsRes.rows.map(mapEventRow)
          };
        })
      );
    },

    async getAdminOverview(filter) {
      return run(async (client) => {
        const res = await client.query(
          `SELECT * FROM app_admin_observability_overview($1::timestamptz, $2::timestamptz, $3::text, $4::text)`,
          [filter.startIso, filter.endIso, filter.provider ?? null, filter.model ?? null]
        );
        return buildOverviewFromRow(res.rows[0], {}, filter);
      });
    },

    async getAdminTeams(periodStartInput, filter) {
      const periodStart = periodStartInput ?? currentUtcPeriodStart();
      const endIso = filter?.endIso ?? new Date().toISOString();
      const startIso =
        filter?.startIso ?? new Date(Date.parse(endIso) - 30 * 86_400_000).toISOString();
      return run(async (client) => {
        const res = await client.query(
          `SELECT * FROM app_admin_observability_teams($1::timestamptz, $2::timestamptz, $3::date)`,
          [startIso, endIso, periodStart]
        );
        return res.rows.map((r) => {
          const total = toNum(r.total_requests);
          const failed = toNum(r.failed_requests);
          const cov = computePricingCoverage(
            toNum(r.reported_count),
            toNum(r.priced_reported_count)
          );
          const isComplete = cov.coverage === "complete";
          const budgetInrNum = toNum(r.budget_inr);
          const reportedSpend = toNum(r.spend_inr_estimated_from_reported);
          const resEstSpend = toNum(r.spend_inr_reservation_estimate);
          const reservedSpend = toNum(r.spend_inr_reserved);
          return {
            team_id: String(r.team_id),
            team_name: String(r.team_name),
            total_requests: total,
            failed_requests: failed,
            error_rate_pct: toPct(failed, total),
            token_budget: toNum(r.token_budget),
            tokens_used_provider_reported: toNum(r.tokens_used_provider_reported),
            tokens_used_estimated: toNum(r.tokens_used_estimated),
            tokens_reserved: toNum(r.tokens_reserved),
            budget_inr: budgetInrNum.toFixed(4),
            spend_inr_estimated_from_reported: isComplete ? reportedSpend.toFixed(6) : null,
            spend_inr_reservation_estimate: resEstSpend.toFixed(6),
            spend_inr_reserved: reservedSpend.toFixed(6),
            pricing_coverage: cov.coverage,
            priced_reported_count: cov.priced,
            unpriced_reported_count: cov.unpriced,
            budget_utilization_pct:
              cov.unpriced > 0
                ? null
                : budgetInrNum > 0
                  ? Math.round(((reportedSpend + resEstSpend + reservedSpend) / budgetInrNum) * 10000) / 100
                  : 0,
            p50_latency_ms: toNullableNum(r.p50_latency_ms),
            p95_latency_ms: toNullableNum(r.p95_latency_ms)
          };
        });
      });
    },

    async getAdminProviders(filter) {
      return run(async (client) => {
        const res = await client.query(
          `SELECT * FROM app_admin_observability_providers($1::timestamptz, $2::timestamptz)`,
          [filter.startIso, filter.endIso]
        );
        return res.rows.map(mapProviderMetricRow);
      });
    },

    async getAdminModels(filter) {
      return run(async (client) => {
        const res = await client.query(
          `SELECT * FROM app_admin_observability_models($1::timestamptz, $2::timestamptz)`,
          [filter.startIso, filter.endIso]
        );
        return res.rows.map((r) => ({
          ...mapProviderMetricRow(r),
          model: String(r.model)
        }));
      });
    },

    async listAdminTraces(filter) {
      const limit = clampLimit(filter.limit);
      return run(async (client) => {
        const res = await client.query(
          `SELECT * FROM app_admin_list_traces(
            $1::timestamptz, $2::timestamptz, $3::text, $4::text, $5::text,
            $6::integer, $7::text, $8::uuid, $9::timestamptz, $10::uuid, $11::integer
          )`,
          [
            filter.startIso,
            filter.endIso,
            filter.provider ?? null,
            filter.model ?? null,
            filter.outcome ?? null,
            filter.statusCode ?? null,
            filter.cacheStatus ?? null,
            filter.teamId ?? null,
            filter.cursorStartedAt ?? null,
            filter.cursorId ?? null,
            limit + 1
          ]
        );
        const hasMore = res.rows.length > limit;
        const slice = hasMore ? res.rows.slice(0, limit) : res.rows;
        const traces = slice.map(mapTraceRow);
        const last = hasMore ? traces[traces.length - 1] : undefined;
        return {
          traces,
          next_cursor: last ? encodeTraceCursor(last.started_at, last.id) : null
        };
      });
    }
  };
}

export function createPostgresObservabilityRepository(
  connectionString: string
): ObservabilityRepository {
  return createObservabilityRepository(createPgClientRunner(connectionString));
}
