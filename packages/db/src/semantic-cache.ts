import {
  ProviderIdSchema,
  type ChatCompletionChoice,
  type ProviderId,
  type SemanticCacheStats
} from "@tomato-ai/contracts";
import { createPgClientRunner, withTenantTransaction, type DbRunner } from "./client";
import { SHA256_HEX_REGEX } from "./crypto";

export const SEMANTIC_CACHE_EMBEDDING_DIMENSIONS = 384;

export interface CachedChatResponsePayload {
  readonly object: "chat.completion";
  readonly model: string;
  readonly choices: ChatCompletionChoice[];
}

export interface SemanticCacheLookupInput {
  readonly teamId: string;
  readonly contextFingerprint: string;
  readonly embedding: readonly number[];
  readonly similarityThreshold: number;
  readonly nowMs?: number;
}

export type SemanticCacheLookupResult =
  | {
      readonly hit: true;
      readonly entryId: string;
      readonly cachedResponse: CachedChatResponsePayload;
      readonly provider: ProviderId;
      readonly model: string;
      readonly similarity: number;
    }
  | { readonly hit: false };

export interface SemanticCacheStoreInput {
  readonly teamId: string;
  readonly contextFingerprint: string;
  readonly queryHash: string;
  readonly embedding: readonly number[];
  readonly cachedResponse: CachedChatResponsePayload;
  readonly provider: ProviderId;
  readonly model: string;
  readonly ttlSeconds: number;
  readonly nowMs?: number;
}

export type SemanticCacheStatField =
  | "hits"
  | "misses"
  | "writes"
  | "bypasses"
  | "embedding_errors";

export interface SemanticCacheRepository {
  lookup(input: SemanticCacheLookupInput): Promise<SemanticCacheLookupResult>;
  store(input: SemanticCacheStoreInput): Promise<void>;
  recordStat(teamId: string, field: SemanticCacheStatField): Promise<void>;
  getStats(teamId: string): Promise<SemanticCacheStats>;
}

function serializeVectorLiteral(embedding: readonly number[]): string {
  if (embedding.length !== SEMANTIC_CACHE_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Semantic cache embedding must have length ${SEMANTIC_CACHE_EMBEDDING_DIMENSIONS}.`
    );
  }
  let normSq = 0;
  for (let i = 0; i < embedding.length; i++) {
    const val = embedding[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error("Semantic cache embedding contains a non-finite number.");
    }
    normSq += val * val;
  }
  if (normSq === 0) {
    throw new Error("Semantic cache embedding must be non-zero.");
  }
  return `[${embedding.join(",")}]`;
}

function assertSha256(value: string, label: string): void {
  if (!SHA256_HEX_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: expected 64-character lowercase SHA-256 hex.`);
  }
}

const STAT_COLUMN_MAP: Record<SemanticCacheStatField, string> = {
  hits: "hits",
  misses: "misses",
  writes: "writes",
  bypasses: "bypasses",
  embedding_errors: "embedding_errors"
};

export function computeCacheHitRate(hits: number, misses: number): number {
  const denominator = hits + misses;
  return denominator > 0 ? hits / denominator : 0;
}

interface CacheLookupRow extends Record<string, unknown> {
  id: string;
  cached_response: CachedChatResponsePayload;
  provider: string;
  model: string;
  similarity: number | string;
}

interface CacheStatsRow extends Record<string, unknown> {
  hits: string | number;
  misses: string | number;
  writes: string | number;
  bypasses: string | number;
  embedding_errors: string | number;
}

export function createSemanticCacheRepository(
  run: DbRunner
): SemanticCacheRepository {
  return {
    async lookup(
      input: SemanticCacheLookupInput
    ): Promise<SemanticCacheLookupResult> {
      assertSha256(input.contextFingerprint, "contextFingerprint");
      const vectorLiteral = serializeVectorLiteral(input.embedding);
      const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();

      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const res = await tx.query<CacheLookupRow>(
            `SELECT
               id,
               cached_response,
               provider,
               model,
               (1 - (embedding <=> $3::vector)) AS similarity
             FROM semantic_cache_entries
             WHERE team_id = $1
               AND context_fingerprint = $2
               AND expires_at > $4::timestamptz
               AND (1 - (embedding <=> $3::vector)) >= $5::double precision
             ORDER BY embedding <=> $3::vector ASC, created_at DESC
             LIMIT 1`,
            [
              input.teamId,
              input.contextFingerprint,
              vectorLiteral,
              nowIso,
              input.similarityThreshold
            ]
          );

          const row = res.rows[0];
          if (!row) {
            return { hit: false };
          }

          await tx.query(
            `UPDATE semantic_cache_entries
                SET hit_count = hit_count + 1,
                    last_hit_at = $2::timestamptz
              WHERE id = $1 AND team_id = $3`,
            [row.id, nowIso, input.teamId]
          );

          return {
            hit: true,
            entryId: row.id,
            cachedResponse: row.cached_response,
            provider: ProviderIdSchema.parse(row.provider),
            model: row.model,
            similarity: Number(row.similarity)
          };
        });
      });
    },

    async store(input: SemanticCacheStoreInput): Promise<void> {
      assertSha256(input.contextFingerprint, "contextFingerprint");
      assertSha256(input.queryHash, "queryHash");
      const vectorLiteral = serializeVectorLiteral(input.embedding);
      const nowMs = input.nowMs ?? Date.now();
      const createdAtIso = new Date(nowMs).toISOString();
      const expiresAtIso = new Date(nowMs + input.ttlSeconds * 1000).toISOString();

      // Store sanitized response without volatile ID, timestamp, or historical usage.
      const sanitized: CachedChatResponsePayload = {
        object: "chat.completion",
        model: input.cachedResponse.model,
        choices: input.cachedResponse.choices
      };

      await run(async (client) => {
        await withTenantTransaction(client, input.teamId, async (tx) => {
          await tx.query(
            `INSERT INTO semantic_cache_entries (
               team_id,
               context_fingerprint,
               query_hash,
               embedding,
               cached_response,
               provider,
               model,
               expires_at,
               created_at,
               last_hit_at,
               hit_count
             )
             VALUES ($1, $2, $3, $4::vector, $5::jsonb, $6, $7, $8::timestamptz, $9::timestamptz, NULL, 0)
             ON CONFLICT (team_id, context_fingerprint, query_hash)
             DO UPDATE SET
               embedding = EXCLUDED.embedding,
               cached_response = EXCLUDED.cached_response,
               provider = EXCLUDED.provider,
               model = EXCLUDED.model,
               expires_at = EXCLUDED.expires_at,
               created_at = EXCLUDED.created_at,
               last_hit_at = NULL,
               hit_count = 0`,
            [
              input.teamId,
              input.contextFingerprint,
              input.queryHash,
              vectorLiteral,
              JSON.stringify(sanitized),
              input.provider,
              input.model,
              expiresAtIso,
              createdAtIso
            ]
          );
        });
      });
    },

    async recordStat(
      teamId: string,
      field: SemanticCacheStatField
    ): Promise<void> {
      const col = STAT_COLUMN_MAP[field];
      await run(async (client) => {
        await withTenantTransaction(client, teamId, async (tx) => {
          await tx.query(
            `INSERT INTO semantic_cache_stats (team_id, ${col}, updated_at)
             VALUES ($1, 1, NOW())
             ON CONFLICT (team_id)
             DO UPDATE SET
               ${col} = semantic_cache_stats.${col} + 1,
               updated_at = NOW()`,
            [teamId]
          );
        });
      });
    },

    async getStats(teamId: string): Promise<SemanticCacheStats> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<CacheStatsRow>(
            `SELECT hits, misses, writes, bypasses, embedding_errors
             FROM semantic_cache_stats
             WHERE team_id = $1`,
            [teamId]
          );
          const row = res.rows[0];
          const hits = row ? Number(row.hits) : 0;
          const misses = row ? Number(row.misses) : 0;
          const writes = row ? Number(row.writes) : 0;
          const bypasses = row ? Number(row.bypasses) : 0;
          const embeddingErrors = row ? Number(row.embedding_errors) : 0;
          return {
            team_id: teamId,
            hits,
            misses,
            writes,
            bypasses,
            embedding_errors: embeddingErrors,
            hit_rate: computeCacheHitRate(hits, misses)
          };
        });
      });
    }
  };
}

export function createPostgresSemanticCacheRepository(
  connectionString: string
): SemanticCacheRepository {
  return createSemanticCacheRepository(createPgClientRunner(connectionString));
}
