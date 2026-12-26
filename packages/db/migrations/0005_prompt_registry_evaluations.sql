-- Tomato AI Migration 0005: M6 tenant-isolated prompt registry & evaluation engine
-- Preserves migrations 0001-0004 and tomato_validation.vector_test_records.
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY on all 7 tenant-owned tables.
-- Uses composite foreign keys with team_id to prevent cross-team references.

CREATE TABLE IF NOT EXISTS prompt_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1024),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NULL CHECK (created_by IS NULL OR char_length(created_by) <= 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prompt_templates_team_name_unique UNIQUE (team_id, name),
  CONSTRAINT prompt_templates_id_team_unique UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_prompt_templates_team_created
  ON prompt_templates (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  prompt_id UUID NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  system_template TEXT NOT NULL DEFAULT '' CHECK (octet_length(system_template) <= 32768),
  user_template TEXT NOT NULL CHECK (char_length(btrim(user_template)) >= 1 AND octet_length(user_template) <= 32768),
  variable_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NULL CHECK (created_by IS NULL OR char_length(created_by) <= 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prompt_versions_prompt_team_fk
    FOREIGN KEY (prompt_id, team_id) REFERENCES prompt_templates(id, team_id) ON DELETE CASCADE,
  CONSTRAINT prompt_versions_prompt_version_unique UNIQUE (prompt_id, version),
  CONSTRAINT prompt_versions_id_prompt_team_unique UNIQUE (id, prompt_id, team_id),
  CONSTRAINT prompt_versions_id_team_unique UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_prompt_versions_team_prompt_version
  ON prompt_versions (team_id, prompt_id, version DESC);

-- Immutability defense-in-depth trigger on prompt_versions (no UPDATE allowed; DELETE only via team CASCADE).
CREATE OR REPLACE FUNCTION prevent_prompt_version_update()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'prompt_versions rows are immutable and cannot be updated'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prompt_versions_immutable ON prompt_versions;
CREATE TRIGGER trg_prompt_versions_immutable
  BEFORE UPDATE ON prompt_versions
  FOR EACH ROW
  EXECUTE FUNCTION prevent_prompt_version_update();

CREATE TABLE IF NOT EXISTS prompt_deployments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  prompt_id UUID NOT NULL,
  prompt_version_id UUID NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  promoted_by TEXT NULL CHECK (promoted_by IS NULL OR char_length(promoted_by) <= 128),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  promoted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prompt_deployments_prompt_team_fk
    FOREIGN KEY (prompt_id, team_id) REFERENCES prompt_templates(id, team_id) ON DELETE CASCADE,
  CONSTRAINT prompt_deployments_version_fk
    FOREIGN KEY (prompt_version_id, prompt_id, team_id) REFERENCES prompt_versions(id, prompt_id, team_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_deployments_one_active
  ON prompt_deployments (prompt_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_prompt_deployments_team_prompt_promoted
  ON prompt_deployments (team_id, prompt_id, promoted_at DESC);

CREATE TABLE IF NOT EXISTS eval_datasets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 128),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1024),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NULL CHECK (created_by IS NULL OR char_length(created_by) <= 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT eval_datasets_team_name_unique UNIQUE (team_id, name),
  CONSTRAINT eval_datasets_id_team_unique UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_eval_datasets_team_created
  ON eval_datasets (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_dataset_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  dataset_id UUID NOT NULL,
  case_key TEXT NOT NULL CHECK (case_key ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
  variables JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected_output TEXT NULL CHECK (expected_output IS NULL OR octet_length(expected_output) <= 16384),
  expected_schema JSONB NULL,
  rule TEXT NOT NULL CHECK (rule IN ('exact_normalized', 'contains', 'json_schema')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT eval_dataset_cases_dataset_team_fk
    FOREIGN KEY (dataset_id, team_id) REFERENCES eval_datasets(id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_dataset_cases_dataset_key_unique UNIQUE (dataset_id, case_key),
  CONSTRAINT eval_dataset_cases_id_dataset_team_unique UNIQUE (id, dataset_id, team_id),
  CONSTRAINT eval_dataset_cases_rule_payload_chk CHECK (
    (rule IN ('exact_normalized', 'contains') AND expected_output IS NOT NULL AND char_length(expected_output) >= 1)
    OR (rule = 'json_schema' AND expected_schema IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_eval_dataset_cases_team_dataset
  ON eval_dataset_cases (team_id, dataset_id, created_at ASC);

CREATE TABLE IF NOT EXISTS eval_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  dataset_id UUID NOT NULL,
  prompt_id UUID NOT NULL,
  version_a_id UUID NOT NULL,
  version_a INTEGER NOT NULL CHECK (version_a >= 1),
  version_b_id UUID NOT NULL,
  version_b INTEGER NOT NULL CHECK (version_b >= 1),
  model_a TEXT NOT NULL CHECK (char_length(btrim(model_a)) >= 1),
  model_b TEXT NOT NULL CHECK (char_length(btrim(model_b)) >= 1),
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('mock', 'live')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  case_limit INTEGER NOT NULL CHECK (case_limit BETWEEN 1 AND 5),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NULL CHECK (created_by IS NULL OR char_length(created_by) <= 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  CONSTRAINT eval_runs_dataset_team_fk
    FOREIGN KEY (dataset_id, team_id) REFERENCES eval_datasets(id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_runs_prompt_team_fk
    FOREIGN KEY (prompt_id, team_id) REFERENCES prompt_templates(id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_runs_version_a_fk
    FOREIGN KEY (version_a_id, prompt_id, team_id) REFERENCES prompt_versions(id, prompt_id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_runs_version_b_fk
    FOREIGN KEY (version_b_id, prompt_id, team_id) REFERENCES prompt_versions(id, prompt_id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_runs_id_dataset_team_unique UNIQUE (id, dataset_id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_team_created
  ON eval_runs (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  dataset_id UUID NOT NULL,
  case_id UUID NOT NULL,
  combination_key TEXT NOT NULL CHECK (combination_key IN ('A', 'B', 'C', 'D')),
  prompt_version_id UUID NOT NULL,
  prompt_version INTEGER NOT NULL CHECK (prompt_version >= 1),
  provider TEXT NULL CHECK (provider IS NULL OR provider IN ('groq', 'cloudflare-workers-ai')),
  model TEXT NOT NULL CHECK (char_length(btrim(model)) >= 1),
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('mock', 'live')),
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
  output_text TEXT NULL CHECK (output_text IS NULL OR octet_length(output_text) <= 32768),
  latency_ms NUMERIC(12, 3) NULL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  latency_source TEXT NOT NULL CHECK (latency_source IN ('measured', 'simulated')),
  input_tokens INTEGER NULL CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER NULL CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER NULL CHECK (total_tokens IS NULL OR total_tokens >= 0),
  usage_available BOOLEAN NOT NULL DEFAULT FALSE,
  estimated_cost_inr NUMERIC(14, 6) NULL CHECK (estimated_cost_inr IS NULL OR estimated_cost_inr >= 0),
  cost_source TEXT NOT NULL CHECK (cost_source IN ('estimated', 'unavailable', 'mock')),
  error_code TEXT NULL CHECK (error_code IS NULL OR char_length(error_code) <= 128),
  error_message TEXT NULL CHECK (error_message IS NULL OR char_length(error_message) <= 512),
  failure_reason TEXT NULL CHECK (failure_reason IS NULL OR char_length(failure_reason) <= 512),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT eval_results_run_dataset_team_fk
    FOREIGN KEY (run_id, dataset_id, team_id) REFERENCES eval_runs(id, dataset_id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_results_case_dataset_team_fk
    FOREIGN KEY (case_id, dataset_id, team_id) REFERENCES eval_dataset_cases(id, dataset_id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_results_version_team_fk
    FOREIGN KEY (prompt_version_id, team_id) REFERENCES prompt_versions(id, team_id) ON DELETE CASCADE,
  CONSTRAINT eval_results_unique_combo_case UNIQUE (run_id, case_id, combination_key)
);

CREATE INDEX IF NOT EXISTS idx_eval_results_team_run
  ON eval_results (team_id, run_id, combination_key, created_at ASC);

-- ENABLE and FORCE ROW LEVEL SECURITY on all 7 M6 tenant-owned tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'prompt_templates',
    'prompt_versions',
    'prompt_deployments',
    'eval_datasets',
    'eval_dataset_cases',
    'eval_runs',
    'eval_results'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_select', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR SELECT USING (team_id = NULLIF(current_setting(''app.current_team_id'', true), '''')::uuid)',
      tbl || '_select',
      tbl
    );

    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_insert', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR INSERT WITH CHECK (team_id = NULLIF(current_setting(''app.current_team_id'', true), '''')::uuid)',
      tbl || '_insert',
      tbl
    );

    IF tbl <> 'prompt_versions' THEN
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_update', tbl);
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR UPDATE USING (team_id = NULLIF(current_setting(''app.current_team_id'', true), '''')::uuid) WITH CHECK (team_id = NULLIF(current_setting(''app.current_team_id'', true), '''')::uuid)',
        tbl || '_update',
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- Minimal least-privilege grants for restricted app role (no UPDATE/DELETE on immutable prompt_versions)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tomato_app') THEN
    GRANT SELECT, INSERT ON TABLE prompt_versions TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE prompt_templates TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE prompt_deployments TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE eval_datasets TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE eval_dataset_cases TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE eval_runs TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE eval_results TO tomato_app;
  END IF;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('0005_prompt_registry_evaluations')
ON CONFLICT (version) DO NOTHING;
