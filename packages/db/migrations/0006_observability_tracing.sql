-- Tomato AI Migration 0006: M7 distributed request tracing & observability
-- Preserves migrations 0001-0005 and tomato_validation.vector_test_records.
-- Append-only permissions (SELECT, INSERT) for restricted role tomato_app.
-- ENABLE + FORCE ROW LEVEL SECURITY on both M7 tables.

CREATE TABLE IF NOT EXISTS request_traces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  api_key_id UUID NULL,
  method TEXT NOT NULL CHECK (char_length(method) BETWEEN 1 AND 16),
  route TEXT NOT NULL CHECK (char_length(route) BETWEEN 1 AND 128),
  status_code INTEGER NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  outcome TEXT NOT NULL CHECK (outcome IN (
    'success',
    'error',
    'cancelled',
    'blocked',
    'rate_limited',
    'budget_exceeded'
  )),
  environment TEXT NOT NULL CHECK (char_length(environment) BETWEEN 1 AND 32),
  service_version TEXT NOT NULL CHECK (char_length(service_version) BETWEEN 1 AND 64),
  requested_model TEXT NULL,
  resolved_model TEXT NULL,
  provider TEXT NULL CHECK (provider IS NULL OR provider IN ('groq', 'cloudflare-workers-ai')),
  routing_mode TEXT NULL CHECK (routing_mode IS NULL OR routing_mode IN ('explicit', 'team_policy')),
  routing_policy TEXT NULL,
  fallback_count INTEGER NOT NULL DEFAULT 0 CHECK (fallback_count >= 0),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  cache_status TEXT NULL CHECK (cache_status IS NULL OR cache_status IN ('HIT', 'MISS', 'BYPASS')),
  is_stream BOOLEAN NOT NULL DEFAULT FALSE,
  is_synthetic BOOLEAN NOT NULL DEFAULT FALSE,
  latency_ms NUMERIC(12, 3) NOT NULL CHECK (latency_ms >= 0),
  provider_duration_ms NUMERIC(12, 3) NULL CHECK (provider_duration_ms IS NULL OR provider_duration_ms >= 0),
  time_to_first_data_ms NUMERIC(12, 3) NULL CHECK (time_to_first_data_ms IS NULL OR time_to_first_data_ms >= 0),
  prompt_name TEXT NULL,
  prompt_version INTEGER NULL CHECK (prompt_version IS NULL OR prompt_version >= 1),
  eval_run_id UUID NULL,
  usage_available BOOLEAN NOT NULL DEFAULT FALSE,
  input_tokens INTEGER NULL CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER NULL CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER NULL CHECK (total_tokens IS NULL OR total_tokens >= 0),
  provider_metering JSONB NULL,
  accounting_outcome TEXT NULL,
  error_code TEXT NULL CHECK (error_code IS NULL OR char_length(error_code) <= 128),
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT request_traces_id_team_unique UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_request_traces_team_started
  ON request_traces (team_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_request_traces_started
  ON request_traces (started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_request_traces_team_provider_started
  ON request_traces (team_id, provider, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_traces_team_model_started
  ON request_traces (team_id, resolved_model, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_traces_team_request_id
  ON request_traces (team_id, request_id);
CREATE INDEX IF NOT EXISTS idx_request_traces_created_at
  ON request_traces (created_at);

CREATE TABLE IF NOT EXISTS trace_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1 AND sequence <= 50),
  event_type TEXT NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 64),
  provider TEXT NULL CHECK (provider IS NULL OR provider IN ('groq', 'cloudflare-workers-ai')),
  model TEXT NULL,
  duration_ms NUMERIC(12, 3) NULL CHECK (duration_ms IS NULL OR duration_ms >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT trace_events_trace_team_fk
    FOREIGN KEY (trace_id, team_id) REFERENCES request_traces(id, team_id) ON DELETE CASCADE,
  CONSTRAINT trace_events_trace_seq_unique UNIQUE (trace_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_trace_events_team_trace_seq
  ON trace_events (team_id, trace_id, sequence ASC);

-- ENABLE and FORCE ROW LEVEL SECURITY on both M7 tables (append-only: SELECT + INSERT policies)
ALTER TABLE request_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE request_traces FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS request_traces_select ON request_traces;
CREATE POLICY request_traces_select ON request_traces
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS request_traces_insert ON request_traces;
CREATE POLICY request_traces_insert ON request_traces
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

ALTER TABLE trace_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE trace_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trace_events_select ON trace_events;
CREATE POLICY trace_events_select ON trace_events
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS trace_events_insert ON trace_events;
CREATE POLICY trace_events_insert ON trace_events
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

-- Narrowly scoped read-only SECURITY DEFINER helpers for authenticated platform-admin endpoints.
-- Always invoked only AFTER the gateway verifies TOMATO_ADMIN_API_KEY in constant time.
-- Never returns API keys, hashes, prompts, or raw PII.
CREATE OR REPLACE FUNCTION app_admin_observability_overview(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ,
  p_provider TEXT DEFAULT NULL,
  p_model TEXT DEFAULT NULL
)
RETURNS TABLE (
  total_requests BIGINT,
  successful_requests BIGINT,
  failed_requests BIGINT,
  avg_latency_ms DOUBLE PRECISION,
  p50_latency_ms DOUBLE PRECISION,
  p95_latency_ms DOUBLE PRECISION,
  avg_ttfd_ms DOUBLE PRECISION,
  retry_requests BIGINT,
  fallback_requests BIGINT,
  cache_hits BIGINT,
  cache_misses BIGINT,
  cache_bypasses BIGINT,
  rate_limit_rejections BIGINT,
  budget_rejections BIGINT,
  usage_unavailable_count BIGINT,
  input_tokens BIGINT,
  output_tokens BIGINT,
  total_tokens BIGINT,
  estimated_spend_inr NUMERIC(14, 6),
  has_estimated_spend BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH filtered AS (
    SELECT *
      FROM request_traces
     WHERE is_synthetic = FALSE
       AND started_at >= p_start
       AND started_at <= p_end
       AND (p_provider IS NULL OR provider = p_provider)
       AND (p_model IS NULL OR resolved_model = p_model)
  ),
  ledger_agg AS (
    SELECT
      COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_spend,
      BOOL_OR(accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL) AS has_est
      FROM usage_ledger
     WHERE created_at >= p_start
       AND created_at <= p_end
       AND (p_provider IS NULL OR provider = p_provider)
       AND (p_model IS NULL OR model = p_model)
  )
  SELECT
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
    COALESCE(SUM(total_tokens) FILTER (WHERE usage_available = TRUE), 0)::bigint AS total_tokens,
    (SELECT est_spend FROM ledger_agg) AS estimated_spend_inr,
    COALESCE((SELECT has_est FROM ledger_agg), FALSE) AS has_estimated_spend
  FROM filtered;
$$;

CREATE OR REPLACE FUNCTION app_admin_observability_teams(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ,
  p_period_start DATE
)
RETURNS TABLE (
  team_id UUID,
  team_name TEXT,
  total_requests BIGINT,
  failed_requests BIGINT,
  token_budget BIGINT,
  tokens_used_provider_reported BIGINT,
  tokens_used_estimated BIGINT,
  tokens_reserved BIGINT,
  budget_inr NUMERIC(14, 4),
  spend_inr_estimated_from_reported NUMERIC(14, 6),
  has_reported_spend BOOLEAN,
  spend_inr_reservation_estimate NUMERIC(14, 6),
  spend_inr_reserved NUMERIC(14, 6),
  p50_latency_ms DOUBLE PRECISION,
  p95_latency_ms DOUBLE PRECISION
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH trace_agg AS (
    SELECT
      rt.team_id,
      COUNT(*)::bigint AS total_requests,
      COUNT(*) FILTER (WHERE rt.outcome <> 'success')::bigint AS failed_requests,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p50_latency_ms,
      PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY rt.latency_ms)::double precision AS p95_latency_ms
      FROM request_traces rt
     WHERE rt.is_synthetic = FALSE
       AND rt.started_at >= p_start
       AND rt.started_at <= p_end
     GROUP BY rt.team_id
  ),
  ledger_spend_flag AS (
    SELECT team_id, BOOL_OR(estimated_cost_inr IS NOT NULL AND accounting_source = 'provider_reported') AS has_est
      FROM usage_ledger
     WHERE period_start = p_period_start
     GROUP BY team_id
  )
  SELECT
    t.id AS team_id,
    t.name AS team_name,
    COALESCE(ta.total_requests, 0)::bigint AS total_requests,
    COALESCE(ta.failed_requests, 0)::bigint AS failed_requests,
    t.token_budget,
    COALESCE(p.tokens_used, 0)::bigint AS tokens_used_provider_reported,
    COALESCE(p.estimated_tokens_used, 0)::bigint AS tokens_used_estimated,
    COALESCE(p.tokens_reserved, 0)::bigint AS tokens_reserved,
    t.budget_inr,
    COALESCE(p.spend_inr, 0)::numeric(14,6) AS spend_inr_estimated_from_reported,
    COALESCE(lf.has_est, FALSE) AS has_reported_spend,
    COALESCE(p.estimated_spend_inr, 0)::numeric(14,6) AS spend_inr_reservation_estimate,
    COALESCE(p.spend_reserved_inr, 0)::numeric(14,6) AS spend_inr_reserved,
    ta.p50_latency_ms,
    ta.p95_latency_ms
  FROM teams t
  LEFT JOIN trace_agg ta ON ta.team_id = t.id
  LEFT JOIN team_usage_periods p ON p.team_id = t.id AND p.period_start = p_period_start
  LEFT JOIN ledger_spend_flag lf ON lf.team_id = t.id
  ORDER BY t.created_at DESC
  LIMIT 200;
$$;

CREATE OR REPLACE FUNCTION app_admin_observability_providers(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ
)
RETURNS TABLE (
  provider TEXT,
  total_requests BIGINT,
  successful_requests BIGINT,
  failed_requests BIGINT,
  retry_count BIGINT,
  fallback_count BIGINT,
  avg_latency_ms DOUBLE PRECISION,
  p50_latency_ms DOUBLE PRECISION,
  p95_latency_ms DOUBLE PRECISION,
  input_tokens BIGINT,
  output_tokens BIGINT,
  total_tokens BIGINT,
  estimated_cost_inr NUMERIC(14, 6),
  has_estimated_cost BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH trace_agg AS (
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
     WHERE rt.is_synthetic = FALSE
       AND rt.provider IS NOT NULL
       AND rt.started_at >= p_start
       AND rt.started_at <= p_end
     GROUP BY rt.provider
  ),
  cost_agg AS (
    SELECT
      provider,
      COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
      BOOL_OR(accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL) AS has_est
      FROM usage_ledger
     WHERE provider IS NOT NULL
       AND created_at >= p_start
       AND created_at <= p_end
     GROUP BY provider
  )
  SELECT
    ta.provider,
    ta.total_requests,
    ta.successful_requests,
    ta.failed_requests,
    ta.retry_count,
    ta.fallback_count,
    ta.avg_latency_ms,
    ta.p50_latency_ms,
    ta.p95_latency_ms,
    ta.input_tokens,
    ta.output_tokens,
    ta.total_tokens,
    COALESCE(ca.est_cost, 0)::numeric(14,6) AS estimated_cost_inr,
    COALESCE(ca.has_est, FALSE) AS has_estimated_cost
  FROM trace_agg ta
  LEFT JOIN cost_agg ca ON ca.provider = ta.provider
  ORDER BY ta.total_requests DESC;
$$;

CREATE OR REPLACE FUNCTION app_admin_observability_models(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ
)
RETURNS TABLE (
  provider TEXT,
  model TEXT,
  total_requests BIGINT,
  successful_requests BIGINT,
  failed_requests BIGINT,
  retry_count BIGINT,
  fallback_count BIGINT,
  avg_latency_ms DOUBLE PRECISION,
  p50_latency_ms DOUBLE PRECISION,
  p95_latency_ms DOUBLE PRECISION,
  input_tokens BIGINT,
  output_tokens BIGINT,
  total_tokens BIGINT,
  estimated_cost_inr NUMERIC(14, 6),
  has_estimated_cost BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH trace_agg AS (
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
     WHERE rt.is_synthetic = FALSE
       AND rt.provider IS NOT NULL
       AND rt.resolved_model IS NOT NULL
       AND rt.started_at >= p_start
       AND rt.started_at <= p_end
     GROUP BY rt.provider, rt.resolved_model
  ),
  cost_agg AS (
    SELECT
      provider,
      model,
      COALESCE(SUM(estimated_cost_inr) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL), 0)::numeric(14,6) AS est_cost,
      BOOL_OR(accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL) AS has_est
      FROM usage_ledger
     WHERE provider IS NOT NULL
       AND model IS NOT NULL
       AND created_at >= p_start
       AND created_at <= p_end
     GROUP BY provider, model
  )
  SELECT
    ta.provider,
    ta.model,
    ta.total_requests,
    ta.successful_requests,
    ta.failed_requests,
    ta.retry_count,
    ta.fallback_count,
    ta.avg_latency_ms,
    ta.p50_latency_ms,
    ta.p95_latency_ms,
    ta.input_tokens,
    ta.output_tokens,
    ta.total_tokens,
    COALESCE(ca.est_cost, 0)::numeric(14,6) AS estimated_cost_inr,
    COALESCE(ca.has_est, FALSE) AS has_estimated_cost
  FROM trace_agg ta
  LEFT JOIN cost_agg ca ON ca.provider = ta.provider AND ca.model = ta.model
  ORDER BY ta.total_requests DESC
  LIMIT 100;
$$;

CREATE OR REPLACE FUNCTION app_admin_list_traces(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ,
  p_provider TEXT DEFAULT NULL,
  p_model TEXT DEFAULT NULL,
  p_outcome TEXT DEFAULT NULL,
  p_status_code INTEGER DEFAULT NULL,
  p_cache_status TEXT DEFAULT NULL,
  p_team_id UUID DEFAULT NULL,
  p_cursor_started_at TIMESTAMPTZ DEFAULT NULL,
  p_cursor_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 25
)
RETURNS SETOF request_traces
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT rt.*
    FROM request_traces rt
   WHERE rt.is_synthetic = FALSE
     AND rt.started_at >= p_start
     AND rt.started_at <= p_end
     AND (p_provider IS NULL OR rt.provider = p_provider)
     AND (p_model IS NULL OR rt.resolved_model = p_model)
     AND (p_outcome IS NULL OR rt.outcome = p_outcome)
     AND (p_status_code IS NULL OR rt.status_code = p_status_code)
     AND (p_cache_status IS NULL OR rt.cache_status = p_cache_status)
     AND (p_team_id IS NULL OR rt.team_id = p_team_id)
     AND (
       p_cursor_started_at IS NULL
       OR rt.started_at < p_cursor_started_at
       OR (rt.started_at = p_cursor_started_at AND rt.id < p_cursor_id)
     )
   ORDER BY rt.started_at DESC, rt.id DESC
   LIMIT LEAST(GREATEST(p_limit, 1), 100);
$$;

-- Append-only minimal grants for tomato_app (NO UPDATE / NO DELETE on trace tables)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tomato_app') THEN
    GRANT SELECT, INSERT ON TABLE request_traces TO tomato_app;
    GRANT SELECT, INSERT ON TABLE trace_events TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_overview(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_teams(TIMESTAMPTZ, TIMESTAMPTZ, DATE) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_providers(TIMESTAMPTZ, TIMESTAMPTZ) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_models(TIMESTAMPTZ, TIMESTAMPTZ) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_list_traces(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INTEGER, TEXT, UUID, TIMESTAMPTZ, UUID, INTEGER) TO tomato_app;
  END IF;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('0006_observability_tracing')
ON CONFLICT (version) DO NOTHING;
