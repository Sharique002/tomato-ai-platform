import { z } from "zod";
import { ProviderIdSchema } from "./providers";

export const MAX_TRACE_EVENTS_PER_TRACE = 50;
export const MAX_TRACE_METADATA_BYTES = 1024;
export const DEFAULT_TRACE_RETENTION_DAYS = 30;
export const MAX_OBSERVABILITY_WINDOW_DAYS = 31;
export const MAX_TRACE_PAGE_SIZE = 100;
export const DEFAULT_TRACE_PAGE_SIZE = 25;

export const TraceOutcomeSchema = z.enum([
  "success",
  "error",
  "cancelled",
  "blocked",
  "rate_limited",
  "budget_exceeded"
]);
export type TraceOutcome = z.infer<typeof TraceOutcomeSchema>;

export const TraceEventTypeSchema = z.enum([
  "request_received",
  "authentication_success",
  "authentication_failed",
  "request_validation_failed",
  "prompt_resolved",
  "guardrail_blocked",
  "cache_lookup",
  "budget_reserved",
  "provider_selected",
  "provider_attempt",
  "provider_retry",
  "provider_fallback",
  "provider_circuit_skipped",
  "provider_chaos_injected",
  "provider_completed",
  "provider_failed",
  "schema_validated",
  "schema_repair_attempt",
  "usage_settled",
  "stream_started",
  "stream_first_data",
  "stream_completed",
  "stream_cancelled",
  "request_completed",
  "request_failed"
]);
export type TraceEventType = z.infer<typeof TraceEventTypeSchema>;

export const TraceCacheStatusSchema = z.enum(["HIT", "MISS", "BYPASS"]);
export type TraceCacheStatus = z.infer<typeof TraceCacheStatusSchema>;

export const PricingCoverageSchema = z.enum(["complete", "partial", "unavailable"]);
export type PricingCoverage = z.infer<typeof PricingCoverageSchema>;

export const RequestTraceSummarySchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  request_id: z.string().min(1).max(128),
  api_key_id: z.string().uuid().nullable(),
  method: z.string().min(1).max(16),
  route: z.string().min(1).max(128),
  status_code: z.number().int().min(100).max(599),
  outcome: TraceOutcomeSchema,
  environment: z.string(),
  service_version: z.string(),
  requested_model: z.string().nullable(),
  resolved_model: z.string().nullable(),
  provider: ProviderIdSchema.nullable(),
  routing_mode: z.enum(["explicit", "team_policy"]).nullable(),
  routing_policy: z.string().nullable(),
  fallback_count: z.number().int().nonnegative(),
  retry_count: z.number().int().nonnegative(),
  cache_status: TraceCacheStatusSchema.nullable(),
  is_stream: z.boolean(),
  is_synthetic: z.boolean(),
  latency_ms: z.number().finite().nonnegative(),
  provider_duration_ms: z.number().finite().nonnegative().nullable(),
  time_to_first_data_ms: z.number().finite().nonnegative().nullable(),
  prompt_name: z.string().nullable(),
  prompt_version: z.number().int().positive().nullable(),
  eval_run_id: z.string().uuid().nullable(),
  usage_available: z.boolean(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  total_tokens: z.number().int().nonnegative().nullable(),
  provider_metering: z.record(z.string(), z.unknown()).nullable(),
  accounting_outcome: z.string().nullable(),
  error_code: z.string().nullable(),
  started_at: z.string(),
  completed_at: z.string(),
  created_at: z.string()
});
export type RequestTraceSummary = z.infer<typeof RequestTraceSummarySchema>;

export const TraceEventSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  trace_id: z.string().uuid(),
  sequence: z.number().int().positive().max(MAX_TRACE_EVENTS_PER_TRACE),
  event_type: TraceEventTypeSchema,
  provider: ProviderIdSchema.nullable(),
  model: z.string().nullable(),
  duration_ms: z.number().finite().nonnegative().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string()
});
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const ObservabilityOverviewSchema = z.object({
  window_start: z.string(),
  window_end: z.string(),
  total_requests: z.number().int().nonnegative(),
  successful_requests: z.number().int().nonnegative(),
  failed_requests: z.number().int().nonnegative(),
  success_rate_pct: z.number().finite().min(0).max(100),
  error_rate_pct: z.number().finite().min(0).max(100),
  requests_per_minute: z.number().finite().nonnegative(),
  avg_latency_ms: z.number().finite().nonnegative().nullable(),
  p50_latency_ms: z.number().finite().nonnegative().nullable(),
  p95_latency_ms: z.number().finite().nonnegative().nullable(),
  avg_ttfd_ms: z.number().finite().nonnegative().nullable(),
  retry_rate_pct: z.number().finite().min(0).max(100),
  fallback_rate_pct: z.number().finite().min(0).max(100),
  cache_hits: z.number().int().nonnegative(),
  cache_misses: z.number().int().nonnegative(),
  cache_bypasses: z.number().int().nonnegative(),
  cache_hit_rate_pct: z.number().finite().min(0).max(100),
  rate_limit_rejections: z.number().int().nonnegative(),
  budget_rejections: z.number().int().nonnegative(),
  usage_unavailable_count: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  status_distribution: z.record(z.string(), z.number().int().nonnegative()),
  estimated_spend_inr: z.string().nullable(),
  cost_is_estimate: z.boolean(),
  pricing_coverage: PricingCoverageSchema,
  priced_reported_count: z.number().int().nonnegative(),
  unpriced_reported_count: z.number().int().nonnegative(),
  consistency: z.literal("eventually_consistent_async")
});
export type ObservabilityOverview = z.infer<typeof ObservabilityOverviewSchema>;

export const ObservabilityTimeseriesPointSchema = z.object({
  bucket_start: z.string(),
  total_requests: z.number().int().nonnegative(),
  successful_requests: z.number().int().nonnegative(),
  failed_requests: z.number().int().nonnegative(),
  error_rate_pct: z.number().finite().min(0).max(100),
  p50_latency_ms: z.number().finite().nonnegative().nullable(),
  p95_latency_ms: z.number().finite().nonnegative().nullable()
});
export type ObservabilityTimeseriesPoint = z.infer<
  typeof ObservabilityTimeseriesPointSchema
>;

export const ObservabilityProviderMetricSchema = z.object({
  provider: z.string(),
  total_requests: z.number().int().nonnegative(),
  successful_requests: z.number().int().nonnegative(),
  failed_requests: z.number().int().nonnegative(),
  error_rate_pct: z.number().finite().min(0).max(100),
  retry_count: z.number().int().nonnegative(),
  fallback_count: z.number().int().nonnegative(),
  avg_latency_ms: z.number().finite().nonnegative().nullable(),
  p50_latency_ms: z.number().finite().nonnegative().nullable(),
  p95_latency_ms: z.number().finite().nonnegative().nullable(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  estimated_cost_inr: z.string().nullable(),
  cost_is_estimate: z.boolean(),
  pricing_coverage: PricingCoverageSchema,
  priced_reported_count: z.number().int().nonnegative(),
  unpriced_reported_count: z.number().int().nonnegative()
});
export type ObservabilityProviderMetric = z.infer<
  typeof ObservabilityProviderMetricSchema
>;

export const ObservabilityModelMetricSchema = ObservabilityProviderMetricSchema.extend({
  model: z.string()
});
export type ObservabilityModelMetric = z.infer<
  typeof ObservabilityModelMetricSchema
>;

export const ObservabilityBudgetStatusSchema = z.object({
  team_id: z.string().uuid(),
  period_start: z.string(),
  token_budget: z.number().int().nonnegative(),
  tokens_used_provider_reported: z.number().int().nonnegative(),
  tokens_used_estimated: z.number().int().nonnegative(),
  tokens_reserved: z.number().int().nonnegative(),
  token_utilization_pct: z.number().finite().min(0),
  budget_inr: z.string(),
  spend_inr_estimated_from_reported: z.string().nullable(),
  spend_inr_reservation_estimate: z.string(),
  spend_inr_reserved: z.string(),
  spend_utilization_pct: z.number().finite().min(0).nullable(),
  pricing_available: z.boolean(),
  pricing_coverage: PricingCoverageSchema,
  priced_reported_count: z.number().int().nonnegative(),
  unpriced_reported_count: z.number().int().nonnegative(),
  cost_is_estimate: z.literal(true),
  by_provider: z.array(
    z.object({
      provider: z.string(),
      requests: z.number().int().nonnegative(),
      provider_reported_tokens: z.number().int().nonnegative(),
      estimated_tokens: z.number().int().nonnegative(),
      estimated_cost_inr: z.string().nullable(),
      pricing_coverage: PricingCoverageSchema,
      unpriced_reported_count: z.number().int().nonnegative(),
      reservation_estimate_inr: z.string()
    })
  ),
  by_model: z.array(
    z.object({
      provider: z.string(),
      model: z.string(),
      requests: z.number().int().nonnegative(),
      provider_reported_tokens: z.number().int().nonnegative(),
      estimated_tokens: z.number().int().nonnegative(),
      estimated_cost_inr: z.string().nullable(),
      pricing_coverage: PricingCoverageSchema,
      unpriced_reported_count: z.number().int().nonnegative(),
      reservation_estimate_inr: z.string()
    })
  ),
  daily_spend: z.array(
    z.object({
      day: z.string(),
      provider_reported_tokens: z.number().int().nonnegative(),
      estimated_tokens: z.number().int().nonnegative(),
      estimated_cost_inr: z.string().nullable(),
      pricing_coverage: PricingCoverageSchema,
      unpriced_reported_count: z.number().int().nonnegative(),
      reservation_estimate_inr: z.string()
    })
  )
});
export type ObservabilityBudgetStatus = z.infer<
  typeof ObservabilityBudgetStatusSchema
>;

export const AdminTeamMetricSchema = z.object({
  team_id: z.string().uuid(),
  team_name: z.string(),
  total_requests: z.number().int().nonnegative(),
  failed_requests: z.number().int().nonnegative(),
  error_rate_pct: z.number().finite().min(0).max(100),
  token_budget: z.number().int().nonnegative(),
  tokens_used_provider_reported: z.number().int().nonnegative(),
  tokens_used_estimated: z.number().int().nonnegative(),
  tokens_reserved: z.number().int().nonnegative(),
  budget_inr: z.string(),
  spend_inr_estimated_from_reported: z.string().nullable(),
  spend_inr_reservation_estimate: z.string(),
  spend_inr_reserved: z.string(),
  pricing_coverage: PricingCoverageSchema,
  priced_reported_count: z.number().int().nonnegative(),
  unpriced_reported_count: z.number().int().nonnegative(),
  budget_utilization_pct: z.number().finite().min(0).nullable(),
  p50_latency_ms: z.number().finite().nonnegative().nullable(),
  p95_latency_ms: z.number().finite().nonnegative().nullable()
});
export type AdminTeamMetric = z.infer<typeof AdminTeamMetricSchema>;
