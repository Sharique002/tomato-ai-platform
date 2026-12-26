import type { ProviderId, SemanticCacheStats } from "@tomato-ai/contracts";
import {
  computeCacheHitRate,
  SEMANTIC_CACHE_EMBEDDING_DIMENSIONS,
  type CachedChatResponsePayload,
  type SemanticCacheLookupInput,
  type SemanticCacheLookupResult,
  type SemanticCacheRepository,
  type SemanticCacheStatField,
  type SemanticCacheStoreInput
} from "@tomato-ai/db";

interface StoredEntry {
  id: string;
  teamId: string;
  contextFingerprint: string;
  queryHash: string;
  embedding: number[];
  cachedResponse: CachedChatResponsePayload;
  provider: ProviderId;
  model: string;
  createdAtMs: number;
  expiresAtMs: number;
  lastHitAtMs: number | null;
  hitCount: number;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normASq = 0;
  let normBSq = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normASq += av * av;
    normBSq += bv * bv;
  }
  const denom = Math.sqrt(normASq) * Math.sqrt(normBSq);
  return denom > 0 ? dot / denom : 0;
}

export function createInMemorySemanticCacheRepo(): SemanticCacheRepository & {
  entries: StoredEntry[];
} {
  const entries: StoredEntry[] = [];
  const stats = new Map<
    string,
    {
      hits: number;
      misses: number;
      writes: number;
      bypasses: number;
      embedding_errors: number;
    }
  >();

  const ensureStats = (teamId: string) => {
    let row = stats.get(teamId);
    if (!row) {
      row = { hits: 0, misses: 0, writes: 0, bypasses: 0, embedding_errors: 0 };
      stats.set(teamId, row);
    }
    return row;
  };

  return {
    entries,

    async lookup(
      input: SemanticCacheLookupInput
    ): Promise<SemanticCacheLookupResult> {
      if (input.embedding.length !== SEMANTIC_CACHE_EMBEDDING_DIMENSIONS) {
        throw new Error("Embedding dimension mismatch.");
      }
      const nowMs = input.nowMs ?? Date.now();
      let best: { entry: StoredEntry; similarity: number } | null = null;

      for (const entry of entries) {
        if (entry.teamId !== input.teamId) continue;
        if (entry.contextFingerprint !== input.contextFingerprint) continue;
        if (entry.expiresAtMs <= nowMs) continue;
        const similarity = cosineSimilarity(entry.embedding, input.embedding);
        if (similarity < input.similarityThreshold) continue;
        if (
          !best ||
          similarity > best.similarity ||
          (similarity === best.similarity && entry.createdAtMs > best.entry.createdAtMs)
        ) {
          best = { entry, similarity };
        }
      }

      if (!best) {
        return { hit: false };
      }
      best.entry.hitCount += 1;
      best.entry.lastHitAtMs = nowMs;
      return {
        hit: true,
        entryId: best.entry.id,
        cachedResponse: structuredClone(best.entry.cachedResponse),
        provider: best.entry.provider,
        model: best.entry.model,
        similarity: best.similarity
      };
    },

    async store(input: SemanticCacheStoreInput): Promise<void> {
      if (input.embedding.length !== SEMANTIC_CACHE_EMBEDDING_DIMENSIONS) {
        throw new Error("Embedding dimension mismatch.");
      }
      const nowMs = input.nowMs ?? Date.now();
      const sanitized: CachedChatResponsePayload = {
        object: "chat.completion",
        model: input.cachedResponse.model,
        choices: structuredClone(input.cachedResponse.choices)
      };

      const existingIdx = entries.findIndex(
        (e) =>
          e.teamId === input.teamId &&
          e.contextFingerprint === input.contextFingerprint &&
          e.queryHash === input.queryHash
      );
      const next: StoredEntry = {
        id: existingIdx >= 0 ? entries[existingIdx]!.id : crypto.randomUUID(),
        teamId: input.teamId,
        contextFingerprint: input.contextFingerprint,
        queryHash: input.queryHash,
        embedding: [...input.embedding],
        cachedResponse: sanitized,
        provider: input.provider,
        model: input.model,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + input.ttlSeconds * 1000,
        lastHitAtMs: null,
        hitCount: 0
      };
      if (existingIdx >= 0) {
        entries[existingIdx] = next;
      } else {
        entries.push(next);
      }
    },

    async recordStat(teamId: string, field: SemanticCacheStatField): Promise<void> {
      const row = ensureStats(teamId);
      row[field] += 1;
    },

    async getStats(teamId: string): Promise<SemanticCacheStats> {
      const row = ensureStats(teamId);
      return {
        team_id: teamId,
        hits: row.hits,
        misses: row.misses,
        writes: row.writes,
        bypasses: row.bypasses,
        embedding_errors: row.embedding_errors,
        hit_rate: computeCacheHitRate(row.hits, row.misses)
      };
    }
  };
}
