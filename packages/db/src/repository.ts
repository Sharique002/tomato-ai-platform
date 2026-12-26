import {
  ProviderIdSchema,
  RoutingPolicySchema,
  type ProviderId,
  type RoutingPolicy
} from "@tomato-ai/contracts";
import { createPgClientRunner, withTenantTransaction, type DbRunner } from "./client";
import {
  SHA256_HEX_REGEX,
  extractApiKeyPrefix,
  generateApiKey,
  hashApiKey,
  timingSafeEqualHex
} from "./crypto";
import {
  DEFAULT_TEAM_BUDGET_INR,
  DEFAULT_TEAM_PROVIDER,
  DEFAULT_TEAM_ROUTING_POLICY,
  DEFAULT_TEAM_RPM_LIMIT,
  type ApiKeyMetadataRecord,
  type AuthLookupResult,
  type ProvisionTeamInput,
  type ProvisionTeamResult,
  type TeamRecord,
  type TeamRepository
} from "./types";

interface AuthRow extends Record<string, unknown> {
  api_key_id: string;
  team_id: string;
  key_hash: string;
  key_prefix: string;
  active: boolean;
  revoked_at: Date | string | null;
  team_name: string;
  rpm_limit: number;
  budget_inr: string;
  blocked_topics: string[];
  routing_policy: string;
  default_provider: string;
}

interface ProvisionRow extends Record<string, unknown> {
  team_id: string;
  api_key_id: string;
  team_name: string;
  rpm_limit: number;
  budget_inr: string;
  blocked_topics: string[];
  routing_policy: string;
  default_provider: string;
  created_at: Date | string;
}

interface TeamRow extends Record<string, unknown> {
  id: string;
  name: string;
  rpm_limit: number;
  budget_inr: string;
  blocked_topics: string[];
  routing_policy: string;
  default_provider: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ApiKeyRow extends Record<string, unknown> {
  id: string;
  team_id: string;
  key_prefix: string;
  active: boolean;
  created_at: Date | string;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeBudgetInr(input: number | string | undefined): string {
  if (input === undefined) {
    return DEFAULT_TEAM_BUDGET_INR;
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error("budget_inr must be a non-negative finite number.");
    }
    return input.toFixed(4);
  }
  if (!/^\d+(\.\d{1,4})?$/.test(input)) {
    throw new Error("budget_inr must be a non-negative decimal string.");
  }
  const [whole, frac = ""] = input.split(".");
  return `${whole}.${frac.padEnd(4, "0")}`;
}

function parseRoutingPolicy(raw: string): RoutingPolicy {
  return RoutingPolicySchema.parse(raw);
}

function parseProviderId(raw: string): ProviderId {
  return ProviderIdSchema.parse(raw);
}

export function createTeamRepository(run: DbRunner): TeamRepository {
  return {
    async provisionTeam(input: ProvisionTeamInput = {}): Promise<ProvisionTeamResult> {
      const apiKey = generateApiKey();
      const keyPrefix = extractApiKeyPrefix(apiKey);
      const keyHash = await hashApiKey(apiKey);

      const teamName =
        input.name?.trim() || `eval-team-${crypto.randomUUID().slice(0, 8)}`;
      const rpmLimit = input.rpmLimit ?? DEFAULT_TEAM_RPM_LIMIT;
      const budgetInr = normalizeBudgetInr(input.budgetInr);
      const blockedTopics = (input.blockedTopics ?? []).map((t) => t.trim()).filter(Boolean);
      const routingPolicy = input.routingPolicy ?? DEFAULT_TEAM_ROUTING_POLICY;
      const defaultProvider = input.defaultProvider ?? DEFAULT_TEAM_PROVIDER;

      const result = await run(async (client) => {
        return client.query<ProvisionRow>(
          `SELECT * FROM app_provision_team_with_key($1, $2, $3::numeric(14,4), $4::text[], $5, $6, $7, $8)`,
          [
            teamName,
            rpmLimit,
            budgetInr,
            blockedTopics,
            routingPolicy,
            defaultProvider,
            keyHash,
            keyPrefix
          ]
        );
      });

      const row = result.rows[0];
      if (!row) {
        throw new Error("Team provisioning did not return a created record.");
      }

      return {
        teamId: row.team_id,
        apiKeyId: row.api_key_id,
        keyPrefix,
        apiKey,
        policy: {
          name: row.team_name,
          rpmLimit: Number(row.rpm_limit),
          budgetInr: String(row.budget_inr),
          blockedTopics: [...(row.blocked_topics ?? [])],
          routingPolicy: parseRoutingPolicy(row.routing_policy),
          defaultProvider: parseProviderId(row.default_provider)
        },
        createdAt: toIsoString(row.created_at)
      };
    },

    async authenticateApiKeyHash(keyHash: string): Promise<AuthLookupResult> {
      if (!SHA256_HEX_REGEX.test(keyHash)) {
        return { status: "invalid" };
      }

      const result = await run(async (client) => {
        return client.query<AuthRow>(
          `SELECT * FROM app_authenticate_api_key($1)`,
          [keyHash]
        );
      });

      const row = result.rows[0];
      if (!row) {
        return { status: "invalid" };
      }

      if (!timingSafeEqualHex(row.key_hash, keyHash)) {
        return { status: "invalid" };
      }

      if (!row.active || row.revoked_at !== null) {
        return { status: "revoked" };
      }

      return {
        status: "authenticated",
        teamId: row.team_id,
        apiKeyId: row.api_key_id,
        keyPrefix: row.key_prefix,
        policy: {
          name: row.team_name,
          rpmLimit: Number(row.rpm_limit),
          budgetInr: String(row.budget_inr),
          blockedTopics: [...(row.blocked_topics ?? [])],
          routingPolicy: parseRoutingPolicy(row.routing_policy),
          defaultProvider: parseProviderId(row.default_provider)
        }
      };
    },

    async getTeamById(teamId: string): Promise<TeamRecord | null> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const result = await tx.query<TeamRow>(
            `SELECT id, name, rpm_limit, budget_inr, blocked_topics, routing_policy, default_provider, created_at, updated_at
             FROM teams
             WHERE id = $1`,
            [teamId]
          );
          const row = result.rows[0];
          if (!row) {
            return null;
          }
          return {
            id: row.id,
            name: row.name,
            rpmLimit: Number(row.rpm_limit),
            budgetInr: String(row.budget_inr),
            blockedTopics: [...(row.blocked_topics ?? [])],
            routingPolicy: parseRoutingPolicy(row.routing_policy),
            defaultProvider: parseProviderId(row.default_provider),
            createdAt: toIsoString(row.created_at),
            updatedAt: toIsoString(row.updated_at)
          };
        });
      });
    },

    async listApiKeysForTeam(teamId: string): Promise<ApiKeyMetadataRecord[]> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const result = await tx.query<ApiKeyRow>(
            `SELECT id, team_id, key_prefix, active, created_at, last_used_at, revoked_at
             FROM api_keys
             WHERE team_id = $1
             ORDER BY created_at DESC`,
            [teamId]
          );
          return result.rows.map((row) => ({
            id: row.id,
            teamId: row.team_id,
            keyPrefix: row.key_prefix,
            active: row.active,
            createdAt: toIsoString(row.created_at),
            lastUsedAt: row.last_used_at ? toIsoString(row.last_used_at) : null,
            revokedAt: row.revoked_at ? toIsoString(row.revoked_at) : null
          }));
        });
      });
    },

    async revokeApiKey(teamId: string, apiKeyId: string): Promise<boolean> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const result = await tx.query(
            `UPDATE api_keys
             SET active = FALSE, revoked_at = NOW()
             WHERE id = $1 AND active = TRUE AND revoked_at IS NULL`,
            [apiKeyId]
          );
          return (result.rowCount ?? 0) > 0;
        });
      });
    }
  };
}

export function createPostgresTeamRepository(connectionString: string): TeamRepository {
  return createTeamRepository(createPgClientRunner(connectionString));
}
