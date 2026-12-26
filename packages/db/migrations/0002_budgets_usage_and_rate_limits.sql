-- Tomato AI Migration 0002: M3 budgets, token accounting, usage ledger, and per-key RPM limits
-- Run using the migration/owner direct connection ONLY (never through Hyperdrive or app role).

-- 1. Add per-team token budget (UTC calendar month)
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS token_budget BIGINT NOT NULL DEFAULT 1000000;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teams_token_budget_check'
  ) THEN
    ALTER TABLE teams
      ADD CONSTRAINT teams_token_budget_check CHECK (token_budget >= 0);
  END IF;
END $$;

-- 2. Add per-key RPM limit, backfilling existing keys from their team's current rpm_limit
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS rpm_limit INTEGER;

UPDATE api_keys AS ak
   SET rpm_limit = t.rpm_limit
  FROM teams AS t
 WHERE t.id = ak.team_id
   AND ak.rpm_limit IS NULL;

ALTER TABLE api_keys
  ALTER COLUMN rpm_limit SET DEFAULT 60,
  ALTER COLUMN rpm_limit SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'api_keys_rpm_limit_check'
  ) THEN
    ALTER TABLE api_keys
      ADD CONSTRAINT api_keys_rpm_limit_check CHECK (rpm_limit > 0 AND rpm_limit <= 100000);
  END IF;
END $$;

-- 3. Persistent fixed 1-minute UTC request windows per API key
CREATE TABLE IF NOT EXISTS api_key_rate_windows (
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (api_key_id, window_start)
);

CREATE INDEX IF NOT EXISTS idx_api_key_rate_windows_team_window
  ON api_key_rate_windows (team_id, window_start);

-- 4. Persistent monthly (UTC calendar month) team usage & reservation records
CREATE TABLE IF NOT EXISTS team_usage_periods (
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  tokens_used BIGINT NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  tokens_reserved BIGINT NOT NULL DEFAULT 0 CHECK (tokens_reserved >= 0),
  spend_inr NUMERIC(14, 6) NOT NULL DEFAULT 0 CHECK (spend_inr >= 0),
  spend_reserved_inr NUMERIC(14, 6) NOT NULL DEFAULT 0 CHECK (spend_reserved_inr >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, period_start)
);

-- 5. Usage ledger (one row per gateway request; NULL tokens/cost when provider omits usage)
CREATE TABLE IF NOT EXISTS usage_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id TEXT NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  provider TEXT NULL CHECK (provider IS NULL OR provider IN ('groq', 'cloudflare-workers-ai')),
  model TEXT NULL,
  stream BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN (
    'reserved',
    'completed',
    'completed_usage_unavailable',
    'failed',
    'cancelled'
  )),
  reserved_tokens BIGINT NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  reserved_cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0 CHECK (reserved_cost_inr >= 0),
  input_tokens INTEGER NULL CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER NULL CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER NULL CHECK (total_tokens IS NULL OR total_tokens >= 0),
  estimated_cost_inr NUMERIC(14, 6) NULL CHECK (estimated_cost_inr IS NULL OR estimated_cost_inr >= 0),
  cost_is_estimate BOOLEAN NOT NULL DEFAULT TRUE,
  pricing_source TEXT NULL,
  pricing_effective_date TEXT NULL,
  exchange_rate_usd_to_inr NUMERIC(12, 4) NULL,
  provider_metering JSONB NULL,
  usage_available BOOLEAN NOT NULL DEFAULT FALSE,
  error_code TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ NULL,
  CONSTRAINT usage_ledger_completed_requires_usage_chk
    CHECK (status <> 'completed' OR usage_available = TRUE)
);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_team_created
  ON usage_ledger (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_api_key_created
  ON usage_ledger (api_key_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_team_request
  ON usage_ledger (team_id, request_id);

-- 6. ENABLE and FORCE ROW LEVEL SECURITY on all new tenant-owned tables
ALTER TABLE api_key_rate_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_key_rate_windows FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS api_key_rate_windows_select ON api_key_rate_windows;
CREATE POLICY api_key_rate_windows_select ON api_key_rate_windows
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS api_key_rate_windows_insert ON api_key_rate_windows;
CREATE POLICY api_key_rate_windows_insert ON api_key_rate_windows
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS api_key_rate_windows_update ON api_key_rate_windows;
CREATE POLICY api_key_rate_windows_update ON api_key_rate_windows
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

ALTER TABLE team_usage_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_usage_periods FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS team_usage_periods_select ON team_usage_periods;
CREATE POLICY team_usage_periods_select ON team_usage_periods
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS team_usage_periods_insert ON team_usage_periods;
CREATE POLICY team_usage_periods_insert ON team_usage_periods
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS team_usage_periods_update ON team_usage_periods;
CREATE POLICY team_usage_periods_update ON team_usage_periods
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

ALTER TABLE usage_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_ledger FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS usage_ledger_select ON usage_ledger;
CREATE POLICY usage_ledger_select ON usage_ledger
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS usage_ledger_insert ON usage_ledger;
CREATE POLICY usage_ledger_insert ON usage_ledger
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS usage_ledger_update ON usage_ledger;
CREATE POLICY usage_ledger_update ON usage_ledger
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

-- 7. Update SECURITY DEFINER auth & provisioning helpers (preserve exact security boundaries)
DROP FUNCTION IF EXISTS app_authenticate_api_key(TEXT);
CREATE FUNCTION app_authenticate_api_key(p_key_hash TEXT)
RETURNS TABLE (
  api_key_id UUID,
  team_id UUID,
  key_hash TEXT,
  key_prefix TEXT,
  active BOOLEAN,
  revoked_at TIMESTAMPTZ,
  key_rpm_limit INTEGER,
  team_name TEXT,
  rpm_limit INTEGER,
  token_budget BIGINT,
  budget_inr NUMERIC(14, 4),
  blocked_topics TEXT[],
  routing_policy TEXT,
  default_provider TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  UPDATE api_keys AS ak
     SET last_used_at = NOW()
   WHERE ak.key_hash = p_key_hash
     AND ak.active = TRUE
     AND ak.revoked_at IS NULL;

  RETURN QUERY
  SELECT
    ak.id,
    ak.team_id,
    ak.key_hash,
    ak.key_prefix,
    ak.active,
    ak.revoked_at,
    ak.rpm_limit,
    t.name,
    t.rpm_limit,
    t.token_budget,
    t.budget_inr,
    t.blocked_topics,
    t.routing_policy,
    t.default_provider
  FROM api_keys AS ak
  INNER JOIN teams AS t ON t.id = ak.team_id
  WHERE ak.key_hash = p_key_hash
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION app_authenticate_api_key(TEXT) FROM PUBLIC;

-- Replace provisioning function cleanly with defaults supporting both legacy 8-arg and new 10-arg calls
DROP FUNCTION IF EXISTS app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT, BIGINT, INTEGER);
CREATE FUNCTION app_provision_team_with_key(
  p_name TEXT,
  p_rpm_limit INTEGER,
  p_budget_inr NUMERIC(14, 4),
  p_blocked_topics TEXT[],
  p_routing_policy TEXT,
  p_default_provider TEXT,
  p_key_hash TEXT,
  p_key_prefix TEXT,
  p_token_budget BIGINT DEFAULT 1000000,
  p_key_rpm_limit INTEGER DEFAULT NULL
)
RETURNS TABLE (
  team_id UUID,
  api_key_id UUID,
  team_name TEXT,
  rpm_limit INTEGER,
  key_rpm_limit INTEGER,
  token_budget BIGINT,
  budget_inr NUMERIC(14, 4),
  blocked_topics TEXT[],
  routing_policy TEXT,
  default_provider TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_team teams%ROWTYPE;
  v_key_id UUID;
  v_effective_key_rpm INTEGER;
BEGIN
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid key_hash format' USING ERRCODE = '22023';
  END IF;

  v_effective_key_rpm := COALESCE(p_key_rpm_limit, p_rpm_limit);

  INSERT INTO teams (
    name,
    rpm_limit,
    token_budget,
    budget_inr,
    blocked_topics,
    routing_policy,
    default_provider
  )
  VALUES (
    btrim(p_name),
    p_rpm_limit,
    COALESCE(p_token_budget, 1000000),
    p_budget_inr,
    COALESCE(p_blocked_topics, ARRAY[]::TEXT[]),
    p_routing_policy,
    p_default_provider
  )
  RETURNING * INTO v_team;

  INSERT INTO api_keys (
    team_id,
    key_hash,
    key_prefix,
    rpm_limit,
    active
  )
  VALUES (
    v_team.id,
    p_key_hash,
    p_key_prefix,
    v_effective_key_rpm,
    TRUE
  )
  RETURNING id INTO v_key_id;

  RETURN QUERY
  SELECT
    v_team.id,
    v_key_id,
    v_team.name,
    v_team.rpm_limit,
    v_effective_key_rpm,
    v_team.token_budget,
    v_team.budget_inr,
    v_team.blocked_topics,
    v_team.routing_policy,
    v_team.default_provider,
    v_team.created_at;
END;
$$;

REVOKE ALL ON FUNCTION app_provision_team_with_key(
  TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT, BIGINT, INTEGER
) FROM PUBLIC;

-- Apply minimal grants if restricted app role already exists (idempotent on existing DBs)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tomato_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE api_key_rate_windows TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE team_usage_periods TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE usage_ledger TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_authenticate_api_key(TEXT) TO tomato_app;
    GRANT EXECUTE ON FUNCTION app_provision_team_with_key(
      TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT, BIGINT, INTEGER
    ) TO tomato_app;
  END IF;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('0002_budgets_usage_and_rate_limits')
ON CONFLICT (version) DO NOTHING;
