import type {
  AdminTeamMetric,
  ObservabilityBudgetStatus,
  ObservabilityModelMetric,
  ObservabilityOverview,
  ObservabilityProviderMetric,
  ObservabilityTimeseriesPoint,
  PricingCoverage,
  RequestTraceSummary,
  TraceEvent
} from "@tomato-ai/contracts";
import {
  currentUtcPeriodStart,
  encodeTraceCursor,
  type ObservabilityFilter,
  type ObservabilityRepository,
  type PersistTraceInput
} from "@tomato-ai/db";

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return Math.round(sorted[0]! * 1000) / 1000;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const val = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
  return Math.round(val * 1000) / 1000;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 10000) / 100;
}

function pricingCoverage(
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

export interface InMemoryTeamBudgetFixture {
  teamId: string;
  teamName: string;
  tokenBudget: number;
  budgetInr: string;
  tokensUsed: number;
  estimatedTokensUsed: number;
  tokensReserved: number;
  spendInr: string;
  estimatedSpendInr: string;
  spendReservedInr: string;
  hasReportedPricing: boolean;
  ledgerEntries?: Array<{
    provider: string;
    model: string;
    periodStart: string;
    createdAt: string;
    accountingSource: "provider_reported" | "reservation_estimate" | "released" | "pending";
    totalTokens: number | null;
    estimatedTokens: number | null;
    estimatedCostInr: string | null;
    estimatedUsageCostInr: string | null;
  }>;
}

export class InMemoryObservabilityRepository implements ObservabilityRepository {
  readonly traces: RequestTraceSummary[] = [];
  readonly events: TraceEvent[] = [];
  readonly teamBudgets = new Map<string, InMemoryTeamBudgetFixture>();
  failPersist = false;
  persistDelayMs = 0;

  async persistTrace({ trace, events }: PersistTraceInput): Promise<void> {
    if (this.persistDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.persistDelayMs));
    }
    if (this.failPersist) {
      throw new Error("Simulated trace persistence failure.");
    }
    const createdAt = new Date().toISOString();
    this.traces.push({
      id: trace.id,
      team_id: trace.teamId,
      request_id: trace.requestId,
      api_key_id: trace.apiKeyId,
      method: trace.method,
      route: trace.route,
      status_code: trace.statusCode,
      outcome: trace.outcome,
      environment: trace.environment,
      service_version: trace.serviceVersion,
      requested_model: trace.requestedModel,
      resolved_model: trace.resolvedModel,
      provider: trace.provider,
      routing_mode: trace.routingMode,
      routing_policy: trace.routingPolicy,
      fallback_count: trace.fallbackCount,
      retry_count: trace.retryCount,
      cache_status: trace.cacheStatus,
      is_stream: trace.isStream,
      is_synthetic: trace.isSynthetic,
      latency_ms: trace.latencyMs,
      provider_duration_ms: trace.providerDurationMs,
      time_to_first_data_ms: trace.timeToFirstDataMs,
      prompt_name: trace.promptName,
      prompt_version: trace.promptVersion,
      eval_run_id: trace.evalRunId,
      usage_available: trace.usageAvailable,
      input_tokens: trace.inputTokens,
      output_tokens: trace.outputTokens,
      total_tokens: trace.totalTokens,
      provider_metering: trace.providerMetering,
      accounting_outcome: trace.accountingOutcome,
      error_code: trace.errorCode,
      started_at: trace.startedAt,
      completed_at: trace.completedAt,
      created_at: createdAt
    });
    for (const ev of events) {
      this.events.push({
        id: ev.id,
        team_id: ev.teamId,
        trace_id: ev.traceId,
        sequence: ev.sequence,
        event_type: ev.eventType,
        provider: ev.provider,
        model: ev.model,
        duration_ms: ev.durationMs,
        metadata: ev.metadata,
        created_at: createdAt
      });
    }
  }

  private filterTraces(teamId: string | null, filter: ObservabilityFilter): RequestTraceSummary[] {
    const startMs = Date.parse(filter.startIso);
    const endMs = Date.parse(filter.endIso);
    return this.traces
      .filter((t) => {
        if (teamId !== null && t.team_id !== teamId) return false;
        if (filter.teamId && t.team_id !== filter.teamId) return false;
        if (t.is_synthetic) return false;
        const ts = Date.parse(t.started_at);
        if (ts < startMs || ts > endMs) return false;
        if (filter.provider && t.provider !== filter.provider) return false;
        if (filter.model && t.resolved_model !== filter.model) return false;
        if (filter.outcome && t.outcome !== filter.outcome) return false;
        if (filter.statusCode !== undefined && t.status_code !== filter.statusCode) return false;
        if (filter.cacheStatus && t.cache_status !== filter.cacheStatus) return false;
        if (filter.promptName && t.prompt_name !== filter.promptName) return false;
        return true;
      })
      .sort((a, b) => {
        const diff = Date.parse(b.started_at) - Date.parse(a.started_at);
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
  }

  private computeOverview(rows: RequestTraceSummary[], teamId: string | null, filter: ObservabilityFilter): ObservabilityOverview {
    const total = rows.length;
    const ok = rows.filter((r) => r.outcome === "success").length;
    const failed = total - ok;
    const latencies = rows.map((r) => r.latency_ms);
    const avgLatency =
      latencies.length > 0
        ? Math.round((latencies.reduce((s, x) => s + x, 0) / latencies.length) * 1000) / 1000
        : null;
    const ttfds = rows.map((r) => r.time_to_first_data_ms).filter((x): x is number => x !== null);
    const avgTtfd =
      ttfds.length > 0
        ? Math.round((ttfds.reduce((s, x) => s + x, 0) / ttfds.length) * 1000) / 1000
        : null;
    const hits = rows.filter((r) => r.cache_status === "HIT").length;
    const misses = rows.filter((r) => r.cache_status === "MISS").length;
    const bypasses = rows.filter((r) => r.cache_status === "BYPASS").length;
    const statusDist: Record<string, number> = {};
    for (const r of rows) {
      const k = String(r.status_code);
      statusDist[k] = (statusDist[k] ?? 0) + 1;
    }

    let reportedCnt = 0;
    let pricedCnt = 0;
    let estSum = 0;
    const startMs = Date.parse(filter.startIso);
    const endMs = Date.parse(filter.endIso);
    for (const b of this.teamBudgets.values()) {
      if (teamId !== null && b.teamId !== teamId) continue;
      for (const e of b.ledgerEntries ?? []) {
        const ts = Date.parse(e.createdAt);
        if (ts < startMs || ts > endMs) continue;
        if (filter.provider && e.provider !== filter.provider) continue;
        if (filter.model && e.model !== filter.model) continue;
        if (e.accountingSource === "provider_reported") {
          reportedCnt += 1;
          if (e.estimatedCostInr !== null) {
            pricedCnt += 1;
            estSum += Number(e.estimatedCostInr);
          }
        }
      }
    }
    const cov = pricingCoverage(reportedCnt, pricedCnt);
    const isComplete = cov.coverage === "complete";

    const windowMinutes = Math.max(1, (endMs - startMs) / 60_000);
    return {
      window_start: filter.startIso,
      window_end: filter.endIso,
      total_requests: total,
      successful_requests: ok,
      failed_requests: failed,
      success_rate_pct: pct(ok, total),
      error_rate_pct: pct(failed, total),
      requests_per_minute: Math.round((total / windowMinutes) * 100) / 100,
      avg_latency_ms: avgLatency,
      p50_latency_ms: percentile(latencies, 0.5),
      p95_latency_ms: percentile(latencies, 0.95),
      avg_ttfd_ms: avgTtfd,
      retry_rate_pct: pct(rows.filter((r) => r.retry_count > 0).length, total),
      fallback_rate_pct: pct(rows.filter((r) => r.fallback_count > 0).length, total),
      cache_hits: hits,
      cache_misses: misses,
      cache_bypasses: bypasses,
      cache_hit_rate_pct: pct(hits, hits + misses),
      rate_limit_rejections: rows.filter((r) => r.outcome === "rate_limited").length,
      budget_rejections: rows.filter((r) => r.outcome === "budget_exceeded").length,
      usage_unavailable_count: rows.filter(
        (r) => !r.usage_available && r.outcome === "success" && r.cache_status !== "HIT"
      ).length,
      input_tokens: rows.reduce((s, r) => s + (r.usage_available ? (r.input_tokens ?? 0) : 0), 0),
      output_tokens: rows.reduce((s, r) => s + (r.usage_available ? (r.output_tokens ?? 0) : 0), 0),
      total_tokens: rows.reduce((s, r) => s + (r.usage_available ? (r.total_tokens ?? 0) : 0), 0),
      status_distribution: statusDist,
      estimated_spend_inr: isComplete ? estSum.toFixed(6) : null,
      cost_is_estimate: isComplete,
      pricing_coverage: cov.coverage,
      priced_reported_count: cov.priced,
      unpriced_reported_count: cov.unpriced,
      consistency: "eventually_consistent_async"
    };
  }

  private groupProviderOrModel(
    rows: RequestTraceSummary[],
    teamId: string | null,
    filter: ObservabilityFilter,
    byModel: boolean
  ): Array<ObservabilityProviderMetric & { model?: string }> {
    const groups = new Map<string, RequestTraceSummary[]>();
    for (const r of rows) {
      if (!r.provider || (byModel && !r.resolved_model)) continue;
      const key = byModel ? `${r.provider}|${r.resolved_model}` : r.provider;
      const arr = groups.get(key) ?? [];
      arr.push(r);
      groups.set(key, arr);
    }
    const startMs = Date.parse(filter.startIso);
    const endMs = Date.parse(filter.endIso);
    return [...groups.entries()].map(([key, items]) => {
      const [provider, model] = key.split("|");
      const total = items.length;
      const ok = items.filter((r) => r.outcome === "success").length;
      const failed = total - ok;
      const latencies = items.map((r) => r.latency_ms);
      let reportedCnt = 0;
      let pricedCnt = 0;
      let estCost = 0;
      for (const b of this.teamBudgets.values()) {
        if (teamId !== null && b.teamId !== teamId) continue;
        for (const e of b.ledgerEntries ?? []) {
          const ts = Date.parse(e.createdAt);
          if (ts < startMs || ts > endMs) continue;
          if (e.provider !== provider) continue;
          if (byModel && e.model !== model) continue;
          if (e.accountingSource === "provider_reported") {
            reportedCnt += 1;
            if (e.estimatedCostInr !== null) {
              pricedCnt += 1;
              estCost += Number(e.estimatedCostInr);
            }
          }
        }
      }
      const cov = pricingCoverage(reportedCnt, pricedCnt);
      const isComplete = cov.coverage === "complete";
      return {
        provider: provider!,
        ...(byModel ? { model: model! } : {}),
        total_requests: total,
        successful_requests: ok,
        failed_requests: failed,
        error_rate_pct: pct(failed, total),
        retry_count: items.reduce((s, r) => s + r.retry_count, 0),
        fallback_count: items.reduce((s, r) => s + r.fallback_count, 0),
        avg_latency_ms:
          latencies.length > 0
            ? Math.round((latencies.reduce((s, x) => s + x, 0) / latencies.length) * 1000) / 1000
            : null,
        p50_latency_ms: percentile(latencies, 0.5),
        p95_latency_ms: percentile(latencies, 0.95),
        input_tokens: items.reduce((s, r) => s + (r.usage_available ? (r.input_tokens ?? 0) : 0), 0),
        output_tokens: items.reduce((s, r) => s + (r.usage_available ? (r.output_tokens ?? 0) : 0), 0),
        total_tokens: items.reduce((s, r) => s + (r.usage_available ? (r.total_tokens ?? 0) : 0), 0),
        estimated_cost_inr: isComplete ? estCost.toFixed(6) : null,
        cost_is_estimate: isComplete,
        pricing_coverage: cov.coverage,
        priced_reported_count: cov.priced,
        unpriced_reported_count: cov.unpriced
      };
    });
  }

  async getTeamOverview(teamId: string, filter: ObservabilityFilter) {
    return this.computeOverview(this.filterTraces(teamId, filter), teamId, filter);
  }

  async getTeamTimeseries(teamId: string, filter: ObservabilityFilter) {
    const windowMs = Date.parse(filter.endIso) - Date.parse(filter.startIso);
    const bucketUnit: "hour" | "day" = windowMs <= 2 * 86_400_000 ? "hour" : "day";
    const rows = this.filterTraces(teamId, filter);
    const buckets = new Map<string, RequestTraceSummary[]>();
    for (const r of rows) {
      const d = new Date(r.started_at);
      if (bucketUnit === "hour") {
        d.setUTCMinutes(0, 0, 0);
      } else {
        d.setUTCHours(0, 0, 0, 0);
      }
      const key = d.toISOString();
      const arr = buckets.get(key) ?? [];
      arr.push(r);
      buckets.set(key, arr);
    }
    const points: ObservabilityTimeseriesPoint[] = [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucket_start, items]) => {
        const total = items.length;
        const ok = items.filter((i) => i.outcome === "success").length;
        const failed = total - ok;
        const lats = items.map((i) => i.latency_ms);
        return {
          bucket_start,
          total_requests: total,
          successful_requests: ok,
          failed_requests: failed,
          error_rate_pct: pct(failed, total),
          p50_latency_ms: percentile(lats, 0.5),
          p95_latency_ms: percentile(lats, 0.95)
        };
      });
    return { bucket_unit: bucketUnit, points };
  }

  async getTeamProviders(teamId: string, filter: ObservabilityFilter) {
    return this.groupProviderOrModel(this.filterTraces(teamId, filter), teamId, filter, false);
  }

  async getTeamModels(teamId: string, filter: ObservabilityFilter): Promise<ObservabilityModelMetric[]> {
    return this.groupProviderOrModel(
      this.filterTraces(teamId, filter),
      teamId,
      filter,
      true
    ) as ObservabilityModelMetric[];
  }

  async getTeamBudgetStatus(
    teamId: string,
    periodStartInput?: string
  ): Promise<ObservabilityBudgetStatus | null> {
    const b = this.teamBudgets.get(teamId);
    if (!b) return null;
    const periodStart = periodStartInput ?? currentUtcPeriodStart();
    const entries = (b.ledgerEntries ?? []).filter((e) => e.periodStart === periodStart);
    let teamRep = 0;
    let teamPriced = 0;
    const budgetInrNum = Number(b.budgetInr);
    const spendNum = Number(b.spendInr);
    const estSpendNum = Number(b.estimatedSpendInr);
    const resSpendNum = Number(b.spendReservedInr);

    const byProviderMap = new Map<string, { requests: number; rep: number; repCnt: number; pricedCnt: number; est: number; cost: number; resCost: number }>();
    const byModelMap = new Map<string, { provider: string; model: string; requests: number; rep: number; repCnt: number; pricedCnt: number; est: number; cost: number; resCost: number }>();
    const dailyMap = new Map<string, { rep: number; repCnt: number; pricedCnt: number; est: number; cost: number; resCost: number }>();

    for (const e of entries) {
      const p = byProviderMap.get(e.provider) ?? { requests: 0, rep: 0, repCnt: 0, pricedCnt: 0, est: 0, cost: 0, resCost: 0 };
      p.requests += 1;
      if (e.accountingSource === "provider_reported") {
        teamRep += 1;
        p.repCnt += 1;
        p.rep += e.totalTokens ?? 0;
        if (e.estimatedCostInr !== null) { teamPriced += 1; p.pricedCnt += 1; p.cost += Number(e.estimatedCostInr); }
      } else if (e.accountingSource === "reservation_estimate") {
        p.est += e.estimatedTokens ?? 0;
        p.resCost += Number(e.estimatedUsageCostInr ?? 0);
      }
      byProviderMap.set(e.provider, p);

      const mk = `${e.provider}|${e.model}`;
      const m = byModelMap.get(mk) ?? { provider: e.provider, model: e.model, requests: 0, rep: 0, repCnt: 0, pricedCnt: 0, est: 0, cost: 0, resCost: 0 };
      m.requests += 1;
      if (e.accountingSource === "provider_reported") {
        m.repCnt += 1;
        m.rep += e.totalTokens ?? 0;
        if (e.estimatedCostInr !== null) { m.pricedCnt += 1; m.cost += Number(e.estimatedCostInr); }
      } else if (e.accountingSource === "reservation_estimate") {
        m.est += e.estimatedTokens ?? 0;
        m.resCost += Number(e.estimatedUsageCostInr ?? 0);
      }
      byModelMap.set(mk, m);

      const day = e.createdAt.slice(0, 10);
      const d = dailyMap.get(day) ?? { rep: 0, repCnt: 0, pricedCnt: 0, est: 0, cost: 0, resCost: 0 };
      if (e.accountingSource === "provider_reported") {
        d.repCnt += 1;
        d.rep += e.totalTokens ?? 0;
        if (e.estimatedCostInr !== null) { d.pricedCnt += 1; d.cost += Number(e.estimatedCostInr); }
      } else if (e.accountingSource === "reservation_estimate") {
        d.est += e.estimatedTokens ?? 0;
        d.resCost += Number(e.estimatedUsageCostInr ?? 0);
      }
      dailyMap.set(day, d);
    }

    const teamCov =
      entries.length === 0 && b.hasReportedPricing
        ? pricingCoverage(1, 1)
        : pricingCoverage(teamRep, teamPriced);
    const isComplete = teamCov.coverage === "complete";

    return {
      team_id: b.teamId,
      period_start: periodStart,
      token_budget: b.tokenBudget,
      tokens_used_provider_reported: b.tokensUsed,
      tokens_used_estimated: b.estimatedTokensUsed,
      tokens_reserved: b.tokensReserved,
      token_utilization_pct:
        b.tokenBudget > 0
          ? Math.round(((b.tokensUsed + b.estimatedTokensUsed + b.tokensReserved) / b.tokenBudget) * 10000) / 100
          : 0,
      budget_inr: budgetInrNum.toFixed(4),
      spend_inr_estimated_from_reported: isComplete ? spendNum.toFixed(6) : null,
      spend_inr_reservation_estimate: estSpendNum.toFixed(6),
      spend_inr_reserved: resSpendNum.toFixed(6),
      spend_utilization_pct:
        teamCov.unpriced > 0
          ? null
          : budgetInrNum > 0
            ? Math.round(((spendNum + estSpendNum + resSpendNum) / budgetInrNum) * 10000) / 100
            : 0,
      pricing_available: isComplete,
      pricing_coverage: teamCov.coverage,
      priced_reported_count: teamCov.priced,
      unpriced_reported_count: teamCov.unpriced,
      cost_is_estimate: true,
      by_provider: [...byProviderMap.entries()].map(([provider, v]) => {
        const pCov = pricingCoverage(v.repCnt, v.pricedCnt);
        return {
          provider,
          requests: v.requests,
          provider_reported_tokens: v.rep,
          estimated_tokens: v.est,
          estimated_cost_inr: pCov.coverage === "complete" ? v.cost.toFixed(6) : null,
          pricing_coverage: pCov.coverage,
          unpriced_reported_count: pCov.unpriced,
          reservation_estimate_inr: v.resCost.toFixed(6)
        };
      }),
      by_model: [...byModelMap.values()].map((v) => {
        const mCov = pricingCoverage(v.repCnt, v.pricedCnt);
        return {
          provider: v.provider,
          model: v.model,
          requests: v.requests,
          provider_reported_tokens: v.rep,
          estimated_tokens: v.est,
          estimated_cost_inr: mCov.coverage === "complete" ? v.cost.toFixed(6) : null,
          pricing_coverage: mCov.coverage,
          unpriced_reported_count: mCov.unpriced,
          reservation_estimate_inr: v.resCost.toFixed(6)
        };
      }),
      daily_spend: [...dailyMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => {
        const dCov = pricingCoverage(v.repCnt, v.pricedCnt);
        return {
          day,
          provider_reported_tokens: v.rep,
          estimated_tokens: v.est,
          estimated_cost_inr: dCov.coverage === "complete" ? v.cost.toFixed(6) : null,
          pricing_coverage: dCov.coverage,
          unpriced_reported_count: dCov.unpriced,
          reservation_estimate_inr: v.resCost.toFixed(6)
        };
      })
    };
  }

  private paginate(rows: RequestTraceSummary[], filter: ObservabilityFilter) {
    const limit = filter.limit ?? 25;
    let filtered = rows;
    if (filter.cursorStartedAt && filter.cursorId) {
      const cMs = Date.parse(filter.cursorStartedAt);
      filtered = rows.filter((r) => {
        const ts = Date.parse(r.started_at);
        return ts < cMs || (ts === cMs && r.id < filter.cursorId!);
      });
    }
    const hasMore = filtered.length > limit;
    const traces = hasMore ? filtered.slice(0, limit) : filtered;
    const last = hasMore ? traces[traces.length - 1] : undefined;
    return {
      traces,
      next_cursor: last ? encodeTraceCursor(last.started_at, last.id) : null
    };
  }

  async listTeamTraces(teamId: string, filter: ObservabilityFilter) {
    return this.paginate(this.filterTraces(teamId, filter), filter);
  }

  async getTeamTraceDetail(teamId: string, traceId: string) {
    const trace = this.traces.find((t) => t.team_id === teamId && t.id === traceId);
    if (!trace) return null;
    const events = this.events
      .filter((e) => e.team_id === teamId && e.trace_id === traceId)
      .sort((a, b) => a.sequence - b.sequence);
    return { trace, events };
  }

  async getAdminOverview(filter: ObservabilityFilter) {
    return this.computeOverview(this.filterTraces(null, filter), null, filter);
  }

  async getAdminTeams(periodStartInput?: string, filter?: ObservabilityFilter): Promise<AdminTeamMetric[]> {
    const periodStart = periodStartInput ?? currentUtcPeriodStart();
    const effFilter: ObservabilityFilter = filter ?? {
      startIso: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      endIso: new Date().toISOString()
    };
    const traces = this.filterTraces(null, effFilter);
    return [...this.teamBudgets.values()].map((b) => {
      const items = traces.filter((t) => t.team_id === b.teamId);
      const total = items.length;
      const failed = items.filter((t) => t.outcome !== "success").length;
      const lats = items.map((t) => t.latency_ms);
      const entries = (b.ledgerEntries ?? []).filter((e) => e.periodStart === periodStart);
      let repCnt = 0;
      let pricedCnt = 0;
      for (const e of entries) {
        if (e.accountingSource === "provider_reported") {
          repCnt += 1;
          if (e.estimatedCostInr !== null) pricedCnt += 1;
        }
      }
      const cov =
        entries.length === 0 && b.hasReportedPricing
          ? pricingCoverage(1, 1)
          : pricingCoverage(repCnt, pricedCnt);
      const isComplete = cov.coverage === "complete";
      const budgetInrNum = Number(b.budgetInr);
      const spendNum = Number(b.spendInr);
      const estSpendNum = Number(b.estimatedSpendInr);
      const resSpendNum = Number(b.spendReservedInr);
      return {
        team_id: b.teamId,
        team_name: b.teamName,
        total_requests: total,
        failed_requests: failed,
        error_rate_pct: pct(failed, total),
        token_budget: b.tokenBudget,
        tokens_used_provider_reported: b.tokensUsed,
        tokens_used_estimated: b.estimatedTokensUsed,
        tokens_reserved: b.tokensReserved,
        budget_inr: budgetInrNum.toFixed(4),
        spend_inr_estimated_from_reported: isComplete ? spendNum.toFixed(6) : null,
        spend_inr_reservation_estimate: estSpendNum.toFixed(6),
        spend_inr_reserved: resSpendNum.toFixed(6),
        pricing_coverage: cov.coverage,
        priced_reported_count: cov.priced,
        unpriced_reported_count: cov.unpriced,
        budget_utilization_pct:
          cov.unpriced > 0
            ? null
            : budgetInrNum > 0
              ? Math.round(((spendNum + estSpendNum + resSpendNum) / budgetInrNum) * 10000) / 100
              : 0,
        p50_latency_ms: percentile(lats, 0.5),
        p95_latency_ms: percentile(lats, 0.95)
      };
    });
  }

  async getAdminProviders(filter: ObservabilityFilter) {
    return this.groupProviderOrModel(this.filterTraces(null, filter), null, filter, false);
  }

  async getAdminModels(filter: ObservabilityFilter): Promise<ObservabilityModelMetric[]> {
    return this.groupProviderOrModel(
      this.filterTraces(null, filter),
      null,
      filter,
      true
    ) as ObservabilityModelMetric[];
  }

  async listAdminTraces(filter: ObservabilityFilter) {
    return this.paginate(this.filterTraces(null, filter), filter);
  }
}
