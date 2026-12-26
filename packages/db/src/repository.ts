import {
  ProviderIdSchema,
  RoutingPolicySchema,
  type ProviderId,
  type ProviderMeteringMetadata,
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
  DEFAULT_TEAM_TOKEN_BUDGET,
  getUtcMinuteWindow,
  getUtcMonthPeriodStart,
  type ApiKeyMetadataRecord,
  type AuthLookupResult,
  type BudgetReservationInput,
  type BudgetReservationResult,
  type ProvisionTeamInput,
  type ProvisionTeamResult,
  type RpmCheckResult,
  type SettleAndReserveRepairInput,
  type SettleAndReserveRepairResult,
  type TeamRecord,
  type TeamRepository,
  type AccountingSource,
  type TeamUsagePeriodRecord,
  type UsageLedgerRecord,
  type UsageSettlementInput
} from "./types";

interface AuthRow extends Record<string, unknown> {
  api_key_id: string;
  team_id: string;
  key_hash: string;
  key_prefix: string;
  active: boolean;
  revoked_at: Date | string | null;
  key_rpm_limit: number;
  team_name: string;
  rpm_limit: number;
  token_budget: string | number;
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
  key_rpm_limit: number;
  token_budget: string | number;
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
  token_budget: string | number;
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
  rpm_limit: number;
  active: boolean;
  created_at: Date | string;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

interface UsagePeriodRow extends Record<string, unknown> {
  team_id: string;
  period_start: Date | string;
  tokens_used: string | number;
  estimated_tokens_used: string | number;
  tokens_reserved: string | number;
  spend_inr: string;
  estimated_spend_inr: string;
  spend_reserved_inr: string;
}

interface LedgerRow extends Record<string, unknown> {
  id: string;
  request_id: string;
  team_id: string;
  api_key_id: string;
  period_start: Date | string;
  provider: string | null;
  model: string | null;
  stream: boolean;
  status: UsageLedgerRecord["status"];
  reserved_tokens: string | number;
  reserved_cost_inr: string;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  estimated_cost_inr: string | null;
  estimated_tokens: string | number | null;
  estimated_usage_cost_inr: string | null;
  accounting_source: AccountingSource;
  overage_tokens: string | number;
  overage_cost_inr: string;
  cost_is_estimate: boolean;
  pricing_source: string | null;
  pricing_effective_date: string | null;
  exchange_rate_usd_to_inr: string | null;
  provider_metering: ProviderMeteringMetadata | null;
  usage_available: boolean;
  error_code: string | null;
  created_at: Date | string;
  settled_at: Date | string | null;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toDateString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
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

async function settleLedgerRowInTx(
  tx: { query: <R extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: R[] }> },
  input: UsageSettlementInput
): Promise<{ settled: boolean; periodStart?: string }> {
  const ledgerRes = await tx.query<{
    status: string;
    period_start: Date | string;
    reserved_tokens: string | number;
    reserved_cost_inr: string;
    pricing_source: string | null;
  }>(
    `SELECT status, period_start, reserved_tokens, reserved_cost_inr, pricing_source
     FROM usage_ledger
     WHERE id = $1
     FOR UPDATE`,
    [input.ledgerId]
  );
  const ledger = ledgerRes.rows[0];
  if (!ledger || ledger.status !== "reserved") {
    return { settled: false };
  }

  const periodStart = toDateString(ledger.period_start);
  const hasActualUsage =
    input.outcome === "completed" &&
    input.totalTokens !== undefined &&
    input.inputTokens !== undefined &&
    input.outputTokens !== undefined;
  const isUnavailableCompletion =
    !hasActualUsage &&
    (input.outcome === "completed" ||
      input.outcome === "completed_usage_unavailable");

  const actualTokens = hasActualUsage ? input.totalTokens! : 0;
  const actualCostInr =
    hasActualUsage && input.estimatedCostInr !== undefined
      ? input.estimatedCostInr
      : "0.000000";

  // On completed_usage_unavailable, convert the reservation (or gen-1 scoped estimate override)
  // into separately tracked estimated usage so successful inference cannot bypass budgets.
  const estimatedTokensToCharge = isUnavailableCompletion
    ? (input.unavailableEstimateTokens ?? Number(ledger.reserved_tokens))
    : 0;
  const hasPricingReservation = ledger.pricing_source !== null;
  const estimatedSpendToCharge =
    isUnavailableCompletion && hasPricingReservation
      ? (input.unavailableEstimateCostInr ?? ledger.reserved_cost_inr)
      : "0.000000";

  const ledgerStatus = hasActualUsage
    ? "completed"
    : isUnavailableCompletion
      ? "completed_usage_unavailable"
      : input.outcome;
  const accountingSource: AccountingSource = hasActualUsage
    ? "provider_reported"
    : isUnavailableCompletion
      ? "reservation_estimate"
      : "released";

  await tx.query(
    `UPDATE team_usage_periods
        SET tokens_reserved = GREATEST(0, tokens_reserved - $3::bigint),
            spend_reserved_inr = GREATEST(0, spend_reserved_inr - $4::numeric(14,6)),
            tokens_used = tokens_used + $5::bigint,
            spend_inr = spend_inr + $6::numeric(14,6),
            estimated_tokens_used = estimated_tokens_used + $7::bigint,
            estimated_spend_inr = estimated_spend_inr + $8::numeric(14,6),
            updated_at = NOW()
      WHERE team_id = $1 AND period_start = $2::date`,
    [
      input.teamId,
      periodStart,
      ledger.reserved_tokens,
      ledger.reserved_cost_inr,
      actualTokens,
      actualCostInr,
      estimatedTokensToCharge,
      estimatedSpendToCharge
    ]
  );

  await tx.query(
    `UPDATE usage_ledger
        SET status = $2,
            provider = $3,
            model = $4,
            input_tokens = $5,
            output_tokens = $6,
            total_tokens = $7::integer,
            estimated_cost_inr = $8::numeric(14,6),
            estimated_tokens = $9::bigint,
            estimated_usage_cost_inr = $10::numeric(14,6),
            accounting_source = $11,
            overage_tokens = CASE
              WHEN $15::boolean THEN GREATEST(0::bigint, ($7::integer)::bigint - reserved_tokens)
              ELSE 0::bigint
            END,
            overage_cost_inr = CASE
              WHEN $15::boolean AND $8::numeric(14,6) IS NOT NULL
                THEN GREATEST(0::numeric(14,6), $8::numeric(14,6) - reserved_cost_inr)
              ELSE 0::numeric(14,6)
            END,
            pricing_source = COALESCE($12, pricing_source),
            pricing_effective_date = COALESCE($13, pricing_effective_date),
            exchange_rate_usd_to_inr = COALESCE($14::numeric(12,4), exchange_rate_usd_to_inr),
            provider_metering = $16::jsonb,
            usage_available = $15::boolean,
            error_code = $17,
            settled_at = NOW()
      WHERE id = $1`,
    [
      input.ledgerId,
      ledgerStatus,
      input.provider ?? null,
      input.model ?? null,
      hasActualUsage ? input.inputTokens! : null,
      hasActualUsage ? input.outputTokens! : null,
      hasActualUsage ? input.totalTokens! : null,
      hasActualUsage && input.estimatedCostInr !== undefined ? input.estimatedCostInr : null,
      isUnavailableCompletion ? estimatedTokensToCharge : null,
      isUnavailableCompletion && hasPricingReservation ? estimatedSpendToCharge : null,
      accountingSource,
      input.pricingSource ?? null,
      input.pricingEffectiveDate ?? null,
      input.exchangeRateUsdToInr ?? null,
      hasActualUsage,
      input.providerMetering ? JSON.stringify(input.providerMetering) : null,
      input.errorCode ?? null
    ]
  );

  return { settled: true, periodStart };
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
      const keyRpmLimit = input.keyRpmLimit ?? rpmLimit;
      const tokenBudget = input.tokenBudget ?? DEFAULT_TEAM_TOKEN_BUDGET;
      const budgetInr = normalizeBudgetInr(input.budgetInr);
      const blockedTopics = (input.blockedTopics ?? []).map((t) => t.trim()).filter(Boolean);
      const routingPolicy = input.routingPolicy ?? DEFAULT_TEAM_ROUTING_POLICY;
      const defaultProvider = input.defaultProvider ?? DEFAULT_TEAM_PROVIDER;

      const result = await run(async (client) => {
        return client.query<ProvisionRow>(
          `SELECT * FROM app_provision_team_with_key($1, $2, $3::numeric(14,4), $4::text[], $5, $6, $7, $8, $9::bigint, $10::integer)`,
          [
            teamName,
            rpmLimit,
            budgetInr,
            blockedTopics,
            routingPolicy,
            defaultProvider,
            keyHash,
            keyPrefix,
            tokenBudget,
            keyRpmLimit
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
          keyRpmLimit: Number(row.key_rpm_limit),
          tokenBudget: Number(row.token_budget),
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

      const keyRpmLimit = Number(row.key_rpm_limit);
      return {
        status: "authenticated",
        teamId: row.team_id,
        apiKeyId: row.api_key_id,
        keyPrefix: row.key_prefix,
        keyRpmLimit,
        policy: {
          name: row.team_name,
          rpmLimit: Number(row.rpm_limit),
          keyRpmLimit,
          tokenBudget: Number(row.token_budget),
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
            `SELECT id, name, rpm_limit, token_budget, budget_inr, blocked_topics, routing_policy, default_provider, created_at, updated_at
             FROM teams
             WHERE id = $1`,
            [teamId]
          );
          const row = result.rows[0];
          if (!row) return null;
          return {
            id: row.id,
            name: row.name,
            rpmLimit: Number(row.rpm_limit),
            tokenBudget: Number(row.token_budget),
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
            `SELECT id, team_id, key_prefix, rpm_limit, active, created_at, last_used_at, revoked_at
             FROM api_keys
             WHERE team_id = $1
             ORDER BY created_at DESC`,
            [teamId]
          );
          return result.rows.map((row) => ({
            id: row.id,
            teamId: row.team_id,
            keyPrefix: row.key_prefix,
            rpmLimit: Number(row.rpm_limit),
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
    },

    async consumeApiKeyRpm(
      teamId: string,
      apiKeyId: string,
      rpmLimit: number,
      nowMs = Date.now()
    ): Promise<RpmCheckResult> {
      const { windowStartIso, resetEpochSeconds, retryAfterSeconds } =
        getUtcMinuteWindow(nowMs);

      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<{ request_count: number }>(
            `INSERT INTO api_key_rate_windows (team_id, api_key_id, window_start, request_count, updated_at)
             VALUES ($1, $2, $3::timestamptz, 1, NOW())
             ON CONFLICT (api_key_id, window_start)
             DO UPDATE SET
               request_count = api_key_rate_windows.request_count + 1,
               updated_at = NOW()
               WHERE api_key_rate_windows.request_count < $4
             RETURNING request_count`,
            [teamId, apiKeyId, windowStartIso, rpmLimit]
          );

          const row = res.rows[0];
          if (!row) {
            return {
              allowed: false,
              limit: rpmLimit,
              remaining: 0,
              resetEpochSeconds,
              retryAfterSeconds
            };
          }

          return {
            allowed: true,
            limit: rpmLimit,
            remaining: Math.max(0, rpmLimit - Number(row.request_count)),
            resetEpochSeconds,
            retryAfterSeconds
          };
        });
      });
    },

    async reserveTeamBudget(
      input: BudgetReservationInput
    ): Promise<BudgetReservationResult> {
      const periodStart = getUtcMonthPeriodStart(input.nowMs);

      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          // Lock team row to serialize concurrent reservations for this tenant safely.
          const teamRes = await tx.query<{
            token_budget: string | number;
            budget_inr: string;
          }>(
            `SELECT token_budget, budget_inr FROM teams WHERE id = $1 FOR UPDATE`,
            [input.teamId]
          );
          const teamRow = teamRes.rows[0];
          if (!teamRow) {
            throw new Error("Authenticated team not found for budget reservation.");
          }

          await tx.query(
            `INSERT INTO team_usage_periods (team_id, period_start)
             VALUES ($1, $2::date)
             ON CONFLICT (team_id, period_start) DO NOTHING`,
            [input.teamId, periodStart]
          );

          const checkRes = await tx.query<{
            token_ok: boolean;
            spend_ok: boolean;
            tokens_used: string | number;
            tokens_reserved: string | number;
            spend_inr: string;
            spend_reserved_inr: string;
          }>(
            `SELECT
               (p.tokens_used + p.estimated_tokens_used + p.tokens_reserved + $3::bigint) <= $4::bigint AS token_ok,
               (p.spend_inr + p.estimated_spend_inr + p.spend_reserved_inr + $5::numeric(14,6)) <= $6::numeric(14,4) AS spend_ok,
               (p.tokens_used + p.estimated_tokens_used) AS tokens_used,
               p.tokens_reserved,
               (p.spend_inr + p.estimated_spend_inr) AS spend_inr,
               p.spend_reserved_inr
             FROM team_usage_periods AS p
             WHERE p.team_id = $1 AND p.period_start = $2::date
             FOR UPDATE`,
            [
              input.teamId,
              periodStart,
              input.reserveTokens,
              teamRow.token_budget,
              input.reserveCostInr,
              teamRow.budget_inr
            ]
          );

          const state = checkRes.rows[0];
          if (!state) {
            throw new Error("Usage period row could not be locked.");
          }

          if (!state.token_ok) {
            return {
              allowed: false,
              reason: "team_token_budget_exceeded",
              periodStart,
              limit: String(teamRow.token_budget),
              used: String(state.tokens_used),
              reserved: String(state.tokens_reserved)
            };
          }

          if (input.enforceInr && !state.spend_ok) {
            return {
              allowed: false,
              reason: "team_spend_budget_exceeded",
              periodStart,
              limit: String(teamRow.budget_inr),
              used: String(state.spend_inr),
              reserved: String(state.spend_reserved_inr)
            };
          }

          await tx.query(
            `UPDATE team_usage_periods
                SET tokens_reserved = tokens_reserved + $3::bigint,
                    spend_reserved_inr = spend_reserved_inr + $4::numeric(14,6),
                    updated_at = NOW()
              WHERE team_id = $1 AND period_start = $2::date`,
            [input.teamId, periodStart, input.reserveTokens, input.reserveCostInr]
          );

          const ledgerRes = await tx.query<{ id: string }>(
            `INSERT INTO usage_ledger (
               request_id,
               team_id,
               api_key_id,
               period_start,
               stream,
               status,
               reserved_tokens,
               reserved_cost_inr,
               cost_is_estimate,
               pricing_source,
               pricing_effective_date,
               exchange_rate_usd_to_inr
             )
             VALUES ($1, $2, $3, $4::date, $5, 'reserved', $6::bigint, $7::numeric(14,6), TRUE, $8, $9, $10::numeric(12,4))
             RETURNING id`,
            [
              input.requestId,
              input.teamId,
              input.apiKeyId,
              periodStart,
              input.stream,
              input.reserveTokens,
              input.reserveCostInr,
              input.pricingSource ?? null,
              input.pricingEffectiveDate ?? null,
              input.exchangeRateUsdToInr ?? null
            ]
          );

          const ledgerRow = ledgerRes.rows[0];
          if (!ledgerRow) {
            throw new Error("Failed to insert usage ledger reservation.");
          }

          return {
            allowed: true,
            ledgerId: ledgerRow.id,
            periodStart,
            reservedTokens: input.reserveTokens,
            reservedCostInr: input.reserveCostInr
          };
        });
      });
    },

    async settleUsage(input: UsageSettlementInput): Promise<boolean> {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const settled = await settleLedgerRowInTx(tx, input);
          return settled.settled;
        });
      });
    },

    async settleAndReserveRepair(
      input: SettleAndReserveRepairInput
    ): Promise<SettleAndReserveRepairResult> {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const teamRes = await tx.query<{
            token_budget: string | number;
            budget_inr: string;
          }>(
            `SELECT token_budget, budget_inr FROM teams WHERE id = $1 FOR UPDATE`,
            [input.teamId]
          );
          const teamRow = teamRes.rows[0];
          if (!teamRow) {
            throw new Error("Authenticated team not found for repair budget reservation.");
          }

          const settled = await settleLedgerRowInTx(tx, input.gen1Settlement);
          if (!settled.settled || !settled.periodStart) {
            return {
              settled: false,
              allowed: false,
              reason: "ledger_not_reserved",
              periodStart: "",
              limit: "0",
              used: "0",
              reserved: "0"
            };
          }

          const periodStart = settled.periodStart;
          const checkRes = await tx.query<{
            token_ok: boolean;
            spend_ok: boolean;
            tokens_used: string | number;
            tokens_reserved: string | number;
            spend_inr: string;
            spend_reserved_inr: string;
          }>(
            `SELECT
               (p.tokens_used + p.estimated_tokens_used + p.tokens_reserved + $3::bigint) <= $4::bigint AS token_ok,
               (p.spend_inr + p.estimated_spend_inr + p.spend_reserved_inr + $5::numeric(14,6)) <= $6::numeric(14,4) AS spend_ok,
               (p.tokens_used + p.estimated_tokens_used) AS tokens_used,
               p.tokens_reserved,
               (p.spend_inr + p.estimated_spend_inr) AS spend_inr,
               p.spend_reserved_inr
             FROM team_usage_periods AS p
             WHERE p.team_id = $1 AND p.period_start = $2::date
             FOR UPDATE`,
            [
              input.teamId,
              periodStart,
              input.repairReserveTokens,
              teamRow.token_budget,
              input.repairReserveCostInr,
              teamRow.budget_inr
            ]
          );

          const state = checkRes.rows[0];
          if (!state) {
            throw new Error("Usage period row could not be locked for repair reservation.");
          }

          if (!state.token_ok) {
            return {
              settled: true,
              allowed: false,
              reason: "team_token_budget_exceeded",
              periodStart,
              limit: String(teamRow.token_budget),
              used: String(state.tokens_used),
              reserved: String(state.tokens_reserved)
            };
          }

          if (input.enforceInr && !state.spend_ok) {
            return {
              settled: true,
              allowed: false,
              reason: "team_spend_budget_exceeded",
              periodStart,
              limit: String(teamRow.budget_inr),
              used: String(state.spend_inr),
              reserved: String(state.spend_reserved_inr)
            };
          }

          await tx.query(
            `UPDATE team_usage_periods
                SET tokens_reserved = tokens_reserved + $3::bigint,
                    spend_reserved_inr = spend_reserved_inr + $4::numeric(14,6),
                    updated_at = NOW()
              WHERE team_id = $1 AND period_start = $2::date`,
            [
              input.teamId,
              periodStart,
              input.repairReserveTokens,
              input.repairReserveCostInr
            ]
          );

          const repairRes = await tx.query<{ id: string }>(
            `INSERT INTO usage_ledger (
               request_id,
               team_id,
               api_key_id,
               period_start,
               stream,
               status,
               reserved_tokens,
               reserved_cost_inr,
               cost_is_estimate,
               pricing_source,
               pricing_effective_date,
               exchange_rate_usd_to_inr
             )
             VALUES ($1, $2, $3, $4::date, FALSE, 'reserved', $5::bigint, $6::numeric(14,6), TRUE, $7, $8, $9::numeric(12,4))
             RETURNING id`,
            [
              input.repairRequestId,
              input.teamId,
              input.apiKeyId,
              periodStart,
              input.repairReserveTokens,
              input.repairReserveCostInr,
              input.repairPricingSource ?? null,
              input.repairPricingEffectiveDate ?? null,
              input.repairExchangeRateUsdToInr ?? null
            ]
          );

          const repairRow = repairRes.rows[0];
          if (!repairRow) {
            throw new Error("Failed to insert repair usage ledger reservation.");
          }

          return {
            settled: true,
            allowed: true,
            repairLedgerId: repairRow.id,
            periodStart,
            reservedTokens: input.repairReserveTokens,
            reservedCostInr: input.repairReserveCostInr
          };
        });
      });
    },

    async getUsagePeriod(
      teamId: string,
      periodStart = getUtcMonthPeriodStart()
    ): Promise<TeamUsagePeriodRecord | null> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<UsagePeriodRow>(
            `SELECT team_id, period_start, tokens_used, estimated_tokens_used, tokens_reserved, spend_inr, estimated_spend_inr, spend_reserved_inr
             FROM team_usage_periods
             WHERE team_id = $1 AND period_start = $2::date`,
            [teamId, periodStart]
          );
          const row = res.rows[0];
          if (!row) return null;
          return {
            teamId: row.team_id,
            periodStart: toDateString(row.period_start),
            tokensUsed: Number(row.tokens_used),
            estimatedTokensUsed: Number(row.estimated_tokens_used),
            tokensReserved: Number(row.tokens_reserved),
            spendInr: String(row.spend_inr),
            estimatedSpendInr: String(row.estimated_spend_inr),
            spendReservedInr: String(row.spend_reserved_inr)
          };
        });
      });
    },

    async listUsageLedger(teamId: string): Promise<UsageLedgerRecord[]> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<LedgerRow>(
            `SELECT * FROM usage_ledger
             WHERE team_id = $1
             ORDER BY created_at DESC`,
            [teamId]
          );
          return res.rows.map((row) => ({
            id: row.id,
            requestId: row.request_id,
            teamId: row.team_id,
            apiKeyId: row.api_key_id,
            periodStart: toDateString(row.period_start),
            provider: row.provider ? parseProviderId(row.provider) : null,
            model: row.model,
            stream: row.stream,
            status: row.status,
            reservedTokens: Number(row.reserved_tokens),
            reservedCostInr: String(row.reserved_cost_inr),
            inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
            outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
            totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
            estimatedCostInr: row.estimated_cost_inr === null ? null : String(row.estimated_cost_inr),
            estimatedTokens: row.estimated_tokens === null ? null : Number(row.estimated_tokens),
            estimatedUsageCostInr: row.estimated_usage_cost_inr === null ? null : String(row.estimated_usage_cost_inr),
            accountingSource: row.accounting_source,
            overageTokens: Number(row.overage_tokens ?? 0),
            overageCostInr: String(row.overage_cost_inr ?? "0.000000"),
            costIsEstimate: row.cost_is_estimate,
            pricingSource: row.pricing_source,
            pricingEffectiveDate: row.pricing_effective_date,
            exchangeRateUsdToInr:
              row.exchange_rate_usd_to_inr === null
                ? null
                : String(row.exchange_rate_usd_to_inr),
            providerMetering: row.provider_metering,
            usageAvailable: row.usage_available,
            errorCode: row.error_code,
            createdAt: toIsoString(row.created_at),
            settledAt: row.settled_at ? toIsoString(row.settled_at) : null
          }));
        });
      });
    }
  };
}

export function createPostgresTeamRepository(connectionString: string): TeamRepository {
  return createTeamRepository(createPgClientRunner(connectionString));
}
