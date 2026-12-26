-- Tomato AI Migration 0001: Multi-tenant teams, API keys, constraints, indexes, and RLS
-- Run using the migration/owner direct connection ONLY (never through Hyperdrive or app role).

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 128),
  rpm_limit INTEGER NOT NULL DEFAULT 60 CHECK (rpm_limit > 0 AND rpm_limit <= 100000),
  budget_inr NUMERIC(14, 4) NOT NULL DEFAULT 500.0000 CHECK (budget_inr >= 0),
  blocked_topics TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  routing_policy TEXT NOT NULL DEFAULT 'balanced'
    CHECK (routing_policy IN ('balanced', 'cheapest', 'fastest', 'best_quality')),
  default_provider TEXT NOT NULL DEFAULT 'groq'
    CHECK (default_provider IN ('groq', 'cloudflare-workers-ai')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_prefix TEXT NOT NULL CHECK (char_length(key_prefix) BETWEEN 4 AND 24),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NULL,
  revoked_at TIMESTAMPTZ NULL,
  CONSTRAINT api_keys_revoked_inactive_chk CHECK (revoked_at IS NULL OR active = FALSE)
);

CREATE INDEX IF NOT EXISTS idx_teams_default_provider
  ON teams (default_provider);

CREATE INDEX IF NOT EXISTS idx_api_keys_team_id
  ON api_keys (team_id);

CREATE INDEX IF NOT EXISTS idx_api_keys_active_hash
  ON api_keys (key_hash)
  WHERE active = TRUE AND revoked_at IS NULL;

-- Enforce Row-Level Security (including for table owners when non-superuser)
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS teams_tenant_isolation_select ON teams;
CREATE POLICY teams_tenant_isolation_select ON teams
  FOR SELECT
  USING (id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS teams_tenant_isolation_update ON teams;
CREATE POLICY teams_tenant_isolation_update ON teams
  FOR UPDATE
  USING (id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS api_keys_tenant_isolation_select ON api_keys;
CREATE POLICY api_keys_tenant_isolation_select ON api_keys
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS api_keys_tenant_isolation_update ON api_keys;
CREATE POLICY api_keys_tenant_isolation_update ON api_keys
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

-- Narrowly scoped SECURITY DEFINER helper for authentication before tenant_id is known.
-- Requires exact 64-char SHA-256 hex digest; never allows enumerating keys or teams.
CREATE OR REPLACE FUNCTION app_authenticate_api_key(p_key_hash TEXT)
RETURNS TABLE (
  api_key_id UUID,
  team_id UUID,
  key_hash TEXT,
  key_prefix TEXT,
  active BOOLEAN,
  revoked_at TIMESTAMPTZ,
  team_name TEXT,
  rpm_limit INTEGER,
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

  -- Update last_used_at only for active, unrevoked keys.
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
    t.name,
    t.rpm_limit,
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

-- Narrowly scoped SECURITY DEFINER helper for atomic team + initial API key provisioning.
-- Stores only the SHA-256 key hash and short non-secret prefix.
CREATE OR REPLACE FUNCTION app_provision_team_with_key(
  p_name TEXT,
  p_rpm_limit INTEGER,
  p_budget_inr NUMERIC(14, 4),
  p_blocked_topics TEXT[],
  p_routing_policy TEXT,
  p_default_provider TEXT,
  p_key_hash TEXT,
  p_key_prefix TEXT
)
RETURNS TABLE (
  team_id UUID,
  api_key_id UUID,
  team_name TEXT,
  rpm_limit INTEGER,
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
BEGIN
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid key_hash format' USING ERRCODE = '22023';
  END IF;

  INSERT INTO teams (
    name,
    rpm_limit,
    budget_inr,
    blocked_topics,
    routing_policy,
    default_provider
  )
  VALUES (
    btrim(p_name),
    p_rpm_limit,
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
    active
  )
  VALUES (
    v_team.id,
    p_key_hash,
    p_key_prefix,
    TRUE
  )
  RETURNING id INTO v_key_id;

  RETURN QUERY
  SELECT
    v_team.id,
    v_key_id,
    v_team.name,
    v_team.rpm_limit,
    v_team.budget_inr,
    v_team.blocked_topics,
    v_team.routing_policy,
    v_team.default_provider,
    v_team.created_at;
END;
$$;

REVOKE ALL ON FUNCTION app_provision_team_with_key(
  TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC;

INSERT INTO schema_migrations (version)
VALUES ('0001_teams_and_api_keys')
ON CONFLICT (version) DO NOTHING;
