import type { ProviderId, RoutingPolicy } from "@tomato-ai/contracts";
import {
  extractApiKeyPrefix,
  generateApiKey,
  getUtcMinuteWindow,
  getUtcMonthPeriodStart,
  hashApiKey,
  type BudgetReservationInput,
  type BudgetReservationResult,
  type ProvisionTeamInput,
  type TeamRepository,
  type TeamUsagePeriodRecord,
  type UsageLedgerRecord,
  type UsageSettlementInput
} from "@tomato-ai/db";

export function createInMemoryTeamRepo(): TeamRepository & {
  storedHashes: Set<string>;
  rawKeysSeen: Set<string>;
  addApiKeyForTeam(teamId: string, rpmLimit?: number): Promise<{ apiKey: string; apiKeyId: string }>;
} {
  const teams = new Map<
    string,
    {
      id: string;
      name: string;
      rpmLimit: number;
      tokenBudget: number;
      budgetInr: string;
      blockedTopics: string[];
      routingPolicy: RoutingPolicy;
      defaultProvider: ProviderId;
      createdAt: string;
      updatedAt: string;
    }
  >();
  const keys = new Map<
    string,
    {
      id: string;
      teamId: string;
      keyHash: string;
      keyPrefix: string;
      rpmLimit: number;
      active: boolean;
      createdAt: string;
      lastUsedAt: string | null;
      revokedAt: string | null;
    }
  >();
  const rateWindows = new Map<string, number>();
  const periods = new Map<string, {
    teamId: string;
    periodStart: string;
    tokensUsed: number;
    tokensReserved: number;
    spendInr: number;
    spendReservedInr: number;
  }>();
  const ledger = new Map<string, UsageLedgerRecord>();
  const storedHashes = new Set<string>();
  const rawKeysSeen = new Set<string>();

  const toPeriodRecord = (p: {
    teamId: string;
    periodStart: string;
    tokensUsed: number;
    tokensReserved: number;
    spendInr: number;
    spendReservedInr: number;
  }): TeamUsagePeriodRecord => ({
    teamId: p.teamId,
    periodStart: p.periodStart,
    tokensUsed: p.tokensUsed,
    tokensReserved: p.tokensReserved,
    spendInr: p.spendInr.toFixed(6),
    spendReservedInr: p.spendReservedInr.toFixed(6)
  });

  const addApiKeyForTeam = async (teamId: string, rpmLimit?: number) => {
    const team = teams.get(teamId);
    if (!team) throw new Error("Team not found");
    const apiKey = generateApiKey();
    rawKeysSeen.add(apiKey);
    const keyHash = await hashApiKey(apiKey);
    storedHashes.add(keyHash);
    const apiKeyId = crypto.randomUUID();
    keys.set(keyHash, {
      id: apiKeyId,
      teamId,
      keyHash,
      keyPrefix: extractApiKeyPrefix(apiKey),
      rpmLimit: rpmLimit ?? team.rpmLimit,
      active: true,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null
    });
    return { apiKey, apiKeyId };
  };

  return {
    storedHashes,
    rawKeysSeen,
    addApiKeyForTeam,
    async provisionTeam(input: ProvisionTeamInput = {}) {
      const teamId = crypto.randomUUID();
      const now = new Date().toISOString();
      const rpmLimit = input.rpmLimit ?? 60;
      const keyRpmLimit = input.keyRpmLimit ?? rpmLimit;
      const tokenBudget = input.tokenBudget ?? 1_000_000;
      const budgetInr =
        typeof input.budgetInr === "number"
          ? input.budgetInr.toFixed(4)
          : input.budgetInr ?? "500.0000";

      const team = {
        id: teamId,
        name: input.name ?? `eval-team-${teamId.slice(0, 8)}`,
        rpmLimit,
        tokenBudget,
        budgetInr,
        blockedTopics: [...(input.blockedTopics ?? [])],
        routingPolicy: input.routingPolicy ?? "balanced",
        defaultProvider: input.defaultProvider ?? "groq",
        createdAt: now,
        updatedAt: now
      };
      teams.set(teamId, team);
      const { apiKey, apiKeyId } = await addApiKeyForTeam(teamId, keyRpmLimit);
      return {
        teamId,
        apiKeyId,
        keyPrefix: extractApiKeyPrefix(apiKey),
        apiKey,
        policy: {
          name: team.name,
          rpmLimit: team.rpmLimit,
          keyRpmLimit,
          tokenBudget: team.tokenBudget,
          budgetInr: team.budgetInr,
          blockedTopics: team.blockedTopics,
          routingPolicy: team.routingPolicy,
          defaultProvider: team.defaultProvider
        },
        createdAt: now
      };
    },
    async authenticateApiKeyHash(keyHash) {
      const key = keys.get(keyHash);
      if (!key) return { status: "invalid" };
      if (!key.active || key.revokedAt !== null) return { status: "revoked" };
      const team = teams.get(key.teamId);
      if (!team) return { status: "invalid" };
      key.lastUsedAt = new Date().toISOString();
      return {
        status: "authenticated",
        teamId: team.id,
        apiKeyId: key.id,
        keyPrefix: key.keyPrefix,
        keyRpmLimit: key.rpmLimit,
        policy: {
          name: team.name,
          rpmLimit: team.rpmLimit,
          keyRpmLimit: key.rpmLimit,
          tokenBudget: team.tokenBudget,
          budgetInr: team.budgetInr,
          blockedTopics: team.blockedTopics,
          routingPolicy: team.routingPolicy,
          defaultProvider: team.defaultProvider
        }
      };
    },
    async getTeamById(teamId) {
      return teams.get(teamId) ?? null;
    },
    async listApiKeysForTeam(teamId) {
      return [...keys.values()]
        .filter((k) => k.teamId === teamId)
        .map(({ keyHash: _omit, ...meta }) => meta);
    },
    async revokeApiKey(teamId, apiKeyId) {
      for (const key of keys.values()) {
        if (key.teamId === teamId && key.id === apiKeyId && key.active) {
          key.active = false;
          key.revokedAt = new Date().toISOString();
          return true;
        }
      }
      return false;
    },
    async consumeApiKeyRpm(_teamId, apiKeyId, rpmLimit, nowMs = Date.now()) {
      const { windowStartIso, resetEpochSeconds, retryAfterSeconds } =
        getUtcMinuteWindow(nowMs);
      const mapKey = `${apiKeyId}:${windowStartIso}`;
      const current = rateWindows.get(mapKey) ?? 0;
      if (current >= rpmLimit) {
        return {
          allowed: false,
          limit: rpmLimit,
          remaining: 0,
          resetEpochSeconds,
          retryAfterSeconds
        };
      }
      const next = current + 1;
      rateWindows.set(mapKey, next);
      return {
        allowed: true,
        limit: rpmLimit,
        remaining: Math.max(0, rpmLimit - next),
        resetEpochSeconds,
        retryAfterSeconds
      };
    },
    async reserveTeamBudget(input: BudgetReservationInput): Promise<BudgetReservationResult> {
      const team = teams.get(input.teamId);
      if (!team) throw new Error("Team not found");
      const periodStart = getUtcMonthPeriodStart(input.nowMs);
      const key = `${input.teamId}:${periodStart}`;
      let period = periods.get(key);
      if (!period) {
        period = {
          teamId: input.teamId,
          periodStart,
          tokensUsed: 0,
          tokensReserved: 0,
          spendInr: 0,
          spendReservedInr: 0
        };
        periods.set(key, period);
      }
      if (period.tokensUsed + period.tokensReserved + input.reserveTokens > team.tokenBudget) {
        return {
          allowed: false,
          reason: "team_token_budget_exceeded",
          periodStart,
          limit: String(team.tokenBudget),
          used: String(period.tokensUsed),
          reserved: String(period.tokensReserved)
        };
      }
      const reserveCost = Number(input.reserveCostInr);
      const budgetLimit = Number(team.budgetInr);
      if (
        input.enforceInr &&
        period.spendInr + period.spendReservedInr + reserveCost > budgetLimit + 1e-9
      ) {
        return {
          allowed: false,
          reason: "team_spend_budget_exceeded",
          periodStart,
          limit: team.budgetInr,
          used: period.spendInr.toFixed(6),
          reserved: period.spendReservedInr.toFixed(6)
        };
      }
      period.tokensReserved += input.reserveTokens;
      period.spendReservedInr += reserveCost;
      const ledgerId = crypto.randomUUID();
      ledger.set(ledgerId, {
        id: ledgerId,
        requestId: input.requestId,
        teamId: input.teamId,
        apiKeyId: input.apiKeyId,
        periodStart,
        provider: null,
        model: null,
        stream: input.stream,
        status: "reserved",
        reservedTokens: input.reserveTokens,
        reservedCostInr: input.reserveCostInr,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        estimatedCostInr: null,
        costIsEstimate: true,
        pricingSource: input.pricingSource ?? null,
        pricingEffectiveDate: input.pricingEffectiveDate ?? null,
        exchangeRateUsdToInr: input.exchangeRateUsdToInr ?? null,
        providerMetering: null,
        usageAvailable: false,
        errorCode: null,
        createdAt: new Date().toISOString(),
        settledAt: null
      });
      return {
        allowed: true,
        ledgerId,
        periodStart,
        reservedTokens: input.reserveTokens,
        reservedCostInr: input.reserveCostInr
      };
    },
    async settleUsage(input: UsageSettlementInput) {
      const entry = ledger.get(input.ledgerId);
      if (!entry || entry.teamId !== input.teamId || entry.status !== "reserved") {
        return false;
      }
      const period = periods.get(`${input.teamId}:${entry.periodStart}`);
      const hasUsage =
        input.outcome === "completed" &&
        input.inputTokens !== undefined &&
        input.outputTokens !== undefined &&
        input.totalTokens !== undefined;
      if (period) {
        period.tokensReserved = Math.max(0, period.tokensReserved - entry.reservedTokens);
        period.spendReservedInr = Math.max(
          0,
          period.spendReservedInr - Number(entry.reservedCostInr)
        );
        if (hasUsage) {
          period.tokensUsed += input.totalTokens!;
          if (input.estimatedCostInr !== undefined) {
            period.spendInr += Number(input.estimatedCostInr);
          }
        }
      }
      ledger.set(entry.id, {
        ...entry,
        status: hasUsage
          ? "completed"
          : input.outcome === "completed"
            ? "completed_usage_unavailable"
            : input.outcome,
        provider: input.provider ?? null,
        model: input.model ?? null,
        inputTokens: hasUsage ? input.inputTokens! : null,
        outputTokens: hasUsage ? input.outputTokens! : null,
        totalTokens: hasUsage ? input.totalTokens! : null,
        estimatedCostInr:
          hasUsage && input.estimatedCostInr !== undefined
            ? input.estimatedCostInr
            : null,
        pricingSource: input.pricingSource ?? entry.pricingSource,
        pricingEffectiveDate: input.pricingEffectiveDate ?? entry.pricingEffectiveDate,
        exchangeRateUsdToInr: input.exchangeRateUsdToInr ?? entry.exchangeRateUsdToInr,
        providerMetering: input.providerMetering ?? null,
        usageAvailable: hasUsage,
        errorCode: input.errorCode ?? null,
        settledAt: new Date().toISOString()
      });
      return true;
    },
    async getUsagePeriod(teamId, periodStart = getUtcMonthPeriodStart()) {
      const p = periods.get(`${teamId}:${periodStart}`);
      return p ? toPeriodRecord(p) : null;
    },
    async listUsageLedger(teamId) {
      return [...ledger.values()].filter((r) => r.teamId === teamId);
    }
  };
}
