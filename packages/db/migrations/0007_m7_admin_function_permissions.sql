-- Tomato AI Migration 0007: M7.1 security & cost-accuracy hardening
-- 1. Explicitly revokes default PUBLIC EXECUTE privileges on all 5 SECURITY DEFINER
--    platform-admin functions while preserving explicit EXECUTE grants for tomato_app.
-- 2. Updates the 4 aggregate admin functions (exact same argument signatures, owner,
--    SECURITY DEFINER, and search_path = public, pg_temp) to report true per-scope
--    pricing completeness (complete / partial / unavailable) instead of BOOL_OR.
-- Preserves migrations 0001-0006 and all existing data.

DROP FUNCTION IF EXISTS app_admin_observability_overview(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT);
CREATE FUNCTION app_admin_observability_overview(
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
  has_estimated_spend BOOLEAN,
  reported_count BIGINT,
  priced_reported_count BIGINT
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
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_cnt,
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_cnt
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
    CASE
      WHEN COALESCE((SELECT reported_cnt FROM ledger_agg), 0) > 0
       AND COALESCE((SELECT priced_cnt FROM ledger_agg), 0) = COALESCE((SELECT reported_cnt FROM ledger_agg), 0)
      THEN (SELECT est_spend FROM ledger_agg)
      ELSE NULL::numeric(14,6)
    END AS estimated_spend_inr,
    (
      COALESCE((SELECT reported_cnt FROM ledger_agg), 0) > 0
      AND COALESCE((SELECT priced_cnt FROM ledger_agg), 0) = COALESCE((SELECT reported_cnt FROM ledger_agg), 0)
    ) AS has_estimated_spend,
    COALESCE((SELECT reported_cnt FROM ledger_agg), 0)::bigint AS reported_count,
    COALESCE((SELECT priced_cnt FROM ledger_agg), 0)::bigint AS priced_reported_count
  FROM filtered;
$$;

DROP FUNCTION IF EXISTS app_admin_observability_teams(TIMESTAMPTZ, TIMESTAMPTZ, DATE);
CREATE FUNCTION app_admin_observability_teams(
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
  reported_count BIGINT,
  priced_reported_count BIGINT,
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
  ledger_coverage AS (
    SELECT
      team_id,
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_cnt,
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_cnt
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
    CASE
      WHEN COALESCE(lc.reported_cnt, 0) > 0 AND COALESCE(lc.priced_cnt, 0) = COALESCE(lc.reported_cnt, 0)
      THEN COALESCE(p.spend_inr, 0)::numeric(14,6)
      ELSE NULL::numeric(14,6)
    END AS spend_inr_estimated_from_reported,
    (COALESCE(lc.reported_cnt, 0) > 0 AND COALESCE(lc.priced_cnt, 0) = COALESCE(lc.reported_cnt, 0)) AS has_reported_spend,
    COALESCE(lc.reported_cnt, 0)::bigint AS reported_count,
    COALESCE(lc.priced_cnt, 0)::bigint AS priced_reported_count,
    COALESCE(p.estimated_spend_inr, 0)::numeric(14,6) AS spend_inr_reservation_estimate,
    COALESCE(p.spend_reserved_inr, 0)::numeric(14,6) AS spend_inr_reserved,
    ta.p50_latency_ms,
    ta.p95_latency_ms
  FROM teams t
  LEFT JOIN trace_agg ta ON ta.team_id = t.id
  LEFT JOIN team_usage_periods p ON p.team_id = t.id AND p.period_start = p_period_start
  LEFT JOIN ledger_coverage lc ON lc.team_id = t.id
  ORDER BY t.created_at DESC
  LIMIT 200;
$$;

DROP FUNCTION IF EXISTS app_admin_observability_providers(TIMESTAMPTZ, TIMESTAMPTZ);
CREATE FUNCTION app_admin_observability_providers(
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
  has_estimated_cost BOOLEAN,
  reported_count BIGINT,
  priced_reported_count BIGINT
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
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_cnt,
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_cnt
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
    CASE
      WHEN COALESCE(ca.reported_cnt, 0) > 0 AND COALESCE(ca.priced_cnt, 0) = COALESCE(ca.reported_cnt, 0)
      THEN ca.est_cost
      ELSE NULL::numeric(14,6)
    END AS estimated_cost_inr,
    (COALESCE(ca.reported_cnt, 0) > 0 AND COALESCE(ca.priced_cnt, 0) = COALESCE(ca.reported_cnt, 0)) AS has_estimated_cost,
    COALESCE(ca.reported_cnt, 0)::bigint AS reported_count,
    COALESCE(ca.priced_cnt, 0)::bigint AS priced_reported_count
  FROM trace_agg ta
  LEFT JOIN cost_agg ca ON ca.provider = ta.provider
  ORDER BY ta.total_requests DESC;
$$;

DROP FUNCTION IF EXISTS app_admin_observability_models(TIMESTAMPTZ, TIMESTAMPTZ);
CREATE FUNCTION app_admin_observability_models(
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
  has_estimated_cost BOOLEAN,
  reported_count BIGINT,
  priced_reported_count BIGINT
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
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported')::bigint AS reported_cnt,
      COUNT(*) FILTER (WHERE accounting_source = 'provider_reported' AND estimated_cost_inr IS NOT NULL)::bigint AS priced_cnt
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
    CASE
      WHEN COALESCE(ca.reported_cnt, 0) > 0 AND COALESCE(ca.priced_cnt, 0) = COALESCE(ca.reported_cnt, 0)
      THEN ca.est_cost
      ELSE NULL::numeric(14,6)
    END AS estimated_cost_inr,
    (COALESCE(ca.reported_cnt, 0) > 0 AND COALESCE(ca.priced_cnt, 0) = COALESCE(ca.reported_cnt, 0)) AS has_estimated_cost,
    COALESCE(ca.reported_cnt, 0)::bigint AS reported_count,
    COALESCE(ca.priced_cnt, 0)::bigint AS priced_reported_count
  FROM trace_agg ta
  LEFT JOIN cost_agg ca ON ca.provider = ta.provider AND ca.model = ta.model
  ORDER BY ta.total_requests DESC
  LIMIT 100;
$$;

-- Explicitly revoke default PUBLIC privileges on all 5 SECURITY DEFINER admin functions.
REVOKE ALL ON FUNCTION app_admin_observability_overview(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_observability_teams(TIMESTAMPTZ, TIMESTAMPTZ, DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_observability_providers(TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_observability_models(TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_list_traces(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INTEGER, TEXT, UUID, TIMESTAMPTZ, UUID, INTEGER) FROM PUBLIC;

-- Preserve explicit EXECUTE grant strictly for restricted role tomato_app.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tomato_app') THEN
    GRANT EXECUTE ON FUNCTION app_admin_observability_overview(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_teams(TIMESTAMPTZ, TIMESTAMPTZ, DATE) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_providers(TIMESTAMPTZ, TIMESTAMPTZ) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_observability_models(TIMESTAMPTZ, TIMESTAMPTZ) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_admin_list_traces(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INTEGER, TEXT, UUID, TIMESTAMPTZ, UUID, INTEGER) TO tomato_app;
  END IF;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('0007_m7_admin_function_permissions')
ON CONFLICT (version) DO NOTHING;
