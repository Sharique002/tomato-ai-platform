-- Tomato AI Migration 0004: M4 tenant-isolated semantic cache & cache statistics
-- Uses exact tenant-filtered vector(384) cosine similarity search (no HNSW/IVFFlat yet).
-- Never stores raw user prompts or personal data.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS semantic_cache_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  context_fingerprint TEXT NOT NULL CHECK (context_fingerprint ~ '^[0-9a-f]{64}$'),
  query_hash TEXT NOT NULL CHECK (query_hash ~ '^[0-9a-f]{64}$'),
  embedding vector(384) NOT NULL,
  cached_response JSONB NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('groq', 'cloudflare-workers-ai')),
  model TEXT NOT NULL CHECK (char_length(btrim(model)) >= 1),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_hit_at TIMESTAMPTZ NULL,
  hit_count INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  CONSTRAINT semantic_cache_entries_unique_key
    UNIQUE (team_id, context_fingerprint, query_hash)
);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_entries_lookup
  ON semantic_cache_entries (team_id, context_fingerprint, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_entries_expires
  ON semantic_cache_entries (expires_at);

CREATE TABLE IF NOT EXISTS semantic_cache_stats (
  team_id UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  hits BIGINT NOT NULL DEFAULT 0 CHECK (hits >= 0),
  misses BIGINT NOT NULL DEFAULT 0 CHECK (misses >= 0),
  writes BIGINT NOT NULL DEFAULT 0 CHECK (writes >= 0),
  bypasses BIGINT NOT NULL DEFAULT 0 CHECK (bypasses >= 0),
  embedding_errors BIGINT NOT NULL DEFAULT 0 CHECK (embedding_errors >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ENABLE and FORCE ROW LEVEL SECURITY on both cache tables
ALTER TABLE semantic_cache_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE semantic_cache_entries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS semantic_cache_entries_select ON semantic_cache_entries;
CREATE POLICY semantic_cache_entries_select ON semantic_cache_entries
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS semantic_cache_entries_insert ON semantic_cache_entries;
CREATE POLICY semantic_cache_entries_insert ON semantic_cache_entries
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS semantic_cache_entries_update ON semantic_cache_entries;
CREATE POLICY semantic_cache_entries_update ON semantic_cache_entries
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS semantic_cache_entries_delete ON semantic_cache_entries;
CREATE POLICY semantic_cache_entries_delete ON semantic_cache_entries
  FOR DELETE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

ALTER TABLE semantic_cache_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE semantic_cache_stats FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS semantic_cache_stats_select ON semantic_cache_stats;
CREATE POLICY semantic_cache_stats_select ON semantic_cache_stats
  FOR SELECT
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS semantic_cache_stats_insert ON semantic_cache_stats;
CREATE POLICY semantic_cache_stats_insert ON semantic_cache_stats
  FOR INSERT
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

DROP POLICY IF EXISTS semantic_cache_stats_update ON semantic_cache_stats;
CREATE POLICY semantic_cache_stats_update ON semantic_cache_stats
  FOR UPDATE
  USING (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid)
  WITH CHECK (team_id = NULLIF(current_setting('app.current_team_id', true), '')::uuid);

-- Minimal grants to restricted app role if present
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tomato_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE semantic_cache_entries TO tomato_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE semantic_cache_stats TO tomato_app;
  END IF;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('0004_semantic_cache')
ON CONFLICT (version) DO NOTHING;
