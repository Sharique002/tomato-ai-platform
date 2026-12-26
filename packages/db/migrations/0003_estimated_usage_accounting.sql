-- Tomato AI Migration 0003: Separate estimated usage accounting & overage tracking
-- Fixes Phase 04.1 Finding 1: completed_usage_unavailable retains conservative
-- reservation estimates without fabricating actual provider token counts.

ALTER TABLE team_usage_periods
  ADD COLUMN IF NOT EXISTS estimated_tokens_used BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_spend_inr NUMERIC(14, 6) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'team_usage_periods_estimated_tokens_check'
  ) THEN
    ALTER TABLE team_usage_periods
      ADD CONSTRAINT team_usage_periods_estimated_tokens_check CHECK (estimated_tokens_used >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'team_usage_periods_estimated_spend_check'
  ) THEN
    ALTER TABLE team_usage_periods
      ADD CONSTRAINT team_usage_periods_estimated_spend_check CHECK (estimated_spend_inr >= 0);
  END IF;
END $$;

ALTER TABLE usage_ledger
  ADD COLUMN IF NOT EXISTS estimated_tokens BIGINT NULL,
  ADD COLUMN IF NOT EXISTS estimated_usage_cost_inr NUMERIC(14, 6) NULL,
  ADD COLUMN IF NOT EXISTS accounting_source TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS overage_tokens BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overage_cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0;

-- Backfill accounting_source cleanly for any pre-existing rows
UPDATE usage_ledger
   SET accounting_source = CASE status
     WHEN 'completed' THEN 'provider_reported'
     WHEN 'completed_usage_unavailable' THEN 'reservation_estimate'
     WHEN 'failed' THEN 'released'
     WHEN 'cancelled' THEN 'released'
     ELSE 'pending'
   END
 WHERE accounting_source = 'pending' AND status <> 'reserved';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_estimated_tokens_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_estimated_tokens_check
      CHECK (estimated_tokens IS NULL OR estimated_tokens >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_estimated_usage_cost_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_estimated_usage_cost_check
      CHECK (estimated_usage_cost_inr IS NULL OR estimated_usage_cost_inr >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_accounting_source_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_accounting_source_check
      CHECK (accounting_source IN ('pending', 'provider_reported', 'reservation_estimate', 'released'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_overage_tokens_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_overage_tokens_check CHECK (overage_tokens >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_overage_cost_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_overage_cost_check CHECK (overage_cost_inr >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'usage_ledger_unavailable_actuals_null_chk'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_unavailable_actuals_null_chk
      CHECK (
        status <> 'completed_usage_unavailable'
        OR (
          usage_available = FALSE
          AND input_tokens IS NULL
          AND output_tokens IS NULL
          AND total_tokens IS NULL
          AND estimated_cost_inr IS NULL
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_usage_ledger_pending_status
  ON usage_ledger (team_id, created_at DESC)
  WHERE status = 'reserved';

INSERT INTO schema_migrations (version)
VALUES ('0003_estimated_usage_accounting')
ON CONFLICT (version) DO NOTHING;
