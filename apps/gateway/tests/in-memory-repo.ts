import type { ProviderId, RoutingPolicy } from "@tomato-ai/contracts";
import {
  extractApiKeyPrefix,
  generateApiKey,
  getUtcMinuteWindow,
  getUtcMonthPeriodStart,
  hashApiKey,
  type AccountingSource,
  type BudgetReservationInput,
  type BudgetReservationResult,
  type ProvisionTeamInput,
  type SettleAndReserveRepairInput,
  type SettleAndReserveRepairResult,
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
  const periods = new Map<
    string,
    {
      teamId: string;
      periodStart: string;
      tokensUsed: number;
      estimatedTokensUsed: number;
      tokensReserved: number;
      spendInr: number;
      estimatedSpendInr: number;
      spendReservedInr: number;
    }
  >();
  const ledger = new Map<string, UsageLedgerRecord>();
  const storedHashes = new Set<string>();
  const rawKeysSeen = new Set<string>();

  const toPeriodRecord = (p: {
    teamId: string;
    periodStart: string;
    tokensUsed: number;
    estimatedTokensUsed: number;
    tokensReserved: number;
    spendInr: number;
    estimatedSpendInr: number;
    spendReservedInr: number;
  }): TeamUsagePeriodRecord => ({
    teamId: p.teamId,
    periodStart: p.periodStart,
    tokensUsed: p.tokensUsed,
    estimatedTokensUsed: p.estimatedTokensUsed,
    tokensReserved: p.tokensReserved,
    spendInr: p.spendInr.toFixed(6),
    estimatedSpendInr: p.estimatedSpendInr.toFixed(6),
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
          estimatedTokensUsed: 0,
          tokensReserved: 0,
          spendInr: 0,
          estimatedSpendInr: 0,
          spendReservedInr: 0
        };
        periods.set(key, period);
      }
      const usedTokensTotal = period.tokensUsed + period.estimatedTokensUsed;
      if (usedTokensTotal + period.tokensReserved + input.reserveTokens > team.tokenBudget) {
        return {
          allowed: false,
          reason: "team_token_budget_exceeded",
          periodStart,
          limit: String(team.tokenBudget),
          used: String(usedTokensTotal),
          reserved: String(period.tokensReserved)
        };
      }
      const usedSpendTotal = period.spendInr + period.estimatedSpendInr;
      const reserveCost = Number(input.reserveCostInr);
      const budgetLimit = Number(team.budgetInr);
      if (
        input.enforceInr &&
        usedSpendTotal + period.spendReservedInr + reserveCost > budgetLimit + 1e-9
      ) {
        return {
          allowed: false,
          reason: "team_spend_budget_exceeded",
          periodStart,
          limit: team.budgetInr,
          used: usedSpendTotal.toFixed(6),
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
        estimatedTokens: null,
        estimatedUsageCostInr: null,
        accountingSource: "pending",
        overageTokens: 0,
        overageCostInr: "0.000000",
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
      const hasActualUsage =
        input.outcome === "completed" &&
        input.inputTokens !== undefined &&
        input.outputTokens !== undefined &&
        input.totalTokens !== undefined;
      const isUnavailable =
        !hasActualUsage &&
        (input.outcome === "completed" ||
          input.outcome === "completed_usage_unavailable");
      const hasPricing = entry.pricingSource !== null;
      const estTokens = isUnavailable
        ? (input.unavailableEstimateTokens ?? entry.reservedTokens)
        : null;
      const estCost =
        isUnavailable && hasPricing
          ? (input.unavailableEstimateCostInr ?? entry.reservedCostInr)
          : null;
      const overageTokens = hasActualUsage
        ? Math.max(0, input.totalTokens! - entry.reservedTokens)
        : 0;
      const overageCost =
        hasActualUsage && input.estimatedCostInr !== undefined
          ? Math.max(0, Number(input.estimatedCostInr) - Number(entry.reservedCostInr)).toFixed(6)
          : "0.000000";
      const accountingSource: AccountingSource = hasActualUsage
        ? "provider_reported"
        : isUnavailable
          ? "reservation_estimate"
          : "released";

      if (period) {
        period.tokensReserved = Math.max(0, period.tokensReserved - entry.reservedTokens);
        period.spendReservedInr = Math.max(
          0,
          period.spendReservedInr - Number(entry.reservedCostInr)
        );
        if (hasActualUsage) {
          period.tokensUsed += input.totalTokens!;
          if (input.estimatedCostInr !== undefined) {
            period.spendInr += Number(input.estimatedCostInr);
          }
        } else if (isUnavailable) {
          period.estimatedTokensUsed += estTokens!;
          if (hasPricing && estCost !== null) {
            period.estimatedSpendInr += Number(estCost);
          }
        }
      }

      ledger.set(entry.id, {
        ...entry,
        status: hasActualUsage
          ? "completed"
          : isUnavailable
            ? "completed_usage_unavailable"
            : input.outcome,
        provider: input.provider ?? null,
        model: input.model ?? null,
        inputTokens: hasActualUsage ? input.inputTokens! : null,
        outputTokens: hasActualUsage ? input.outputTokens! : null,
        totalTokens: hasActualUsage ? input.totalTokens! : null,
        estimatedCostInr:
          hasActualUsage && input.estimatedCostInr !== undefined
            ? input.estimatedCostInr
            : null,
        estimatedTokens: estTokens,
        estimatedUsageCostInr: estCost,
        accountingSource,
        overageTokens,
        overageCostInr: overageCost,
        pricingSource: input.pricingSource ?? entry.pricingSource,
        pricingEffectiveDate: input.pricingEffectiveDate ?? entry.pricingEffectiveDate,
        exchangeRateUsdToInr: input.exchangeRateUsdToInr ?? entry.exchangeRateUsdToInr,
        providerMetering: input.providerMetering ?? null,
        usageAvailable: hasActualUsage,
        errorCode: input.errorCode ?? null,
        settledAt: new Date().toISOString()
      });
      return true;
    },
    async settleAndReserveRepair(
      input: SettleAndReserveRepairInput
    ): Promise<SettleAndReserveRepairResult> {
      const team = teams.get(input.teamId);
      if (!team) throw new Error("Team not found");
      const entry = ledger.get(input.gen1Settlement.ledgerId);
      if (!entry || entry.teamId !== input.teamId || entry.status !== "reserved") {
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
      const periodStart = entry.periodStart;
      await this.settleUsage(input.gen1Settlement);
      const period = periods.get(`${input.teamId}:${periodStart}`);
      if (!period) throw new Error("Period not found");

      const projectedTokens =
        period.tokensUsed + period.estimatedTokensUsed + period.tokensReserved + input.repairReserveTokens;
      if (projectedTokens > team.tokenBudget) {
        return {
          settled: true,
          allowed: false,
          reason: "team_token_budget_exceeded",
          periodStart,
          limit: String(team.tokenBudget),
          used: String(period.tokensUsed + period.estimatedTokensUsed),
          reserved: String(period.tokensReserved)
        };
      }

      const projectedSpend =
        period.spendInr + period.estimatedSpendInr + period.spendReservedInr + Number(input.repairReserveCostInr);
      if (input.enforceInr && projectedSpend > Number(team.budgetInr) + 1e-9) {
        return {
          settled: true,
          allowed: false,
          reason: "team_spend_budget_exceeded",
          periodStart,
          limit: team.budgetInr,
          used: (period.spendInr + period.estimatedSpendInr).toFixed(6),
          reserved: period.spendReservedInr.toFixed(6)
        };
      }

      period.tokensReserved += input.repairReserveTokens;
      period.spendReservedInr += Number(input.repairReserveCostInr);
      const repairLedgerId = crypto.randomUUID();
      ledger.set(repairLedgerId, {
        id: repairLedgerId,
        requestId: input.repairRequestId,
        teamId: input.teamId,
        apiKeyId: input.apiKeyId,
        periodStart,
        provider: null,
        model: null,
        stream: false,
        status: "reserved",
        reservedTokens: input.repairReserveTokens,
        reservedCostInr: input.repairReserveCostInr,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        estimatedCostInr: null,
        estimatedTokens: null,
        estimatedUsageCostInr: null,
        accountingSource: "pending",
        overageTokens: 0,
        overageCostInr: "0.000000",
        costIsEstimate: true,
        pricingSource: input.repairPricingSource ?? null,
        pricingEffectiveDate: input.repairPricingEffectiveDate ?? null,
        exchangeRateUsdToInr: input.repairExchangeRateUsdToInr ?? null,
        providerMetering: null,
        usageAvailable: false,
        errorCode: null,
        createdAt: new Date().toISOString(),
        settledAt: null
      });
      return {
        settled: true,
        allowed: true,
        repairLedgerId,
        periodStart,
        reservedTokens: input.repairReserveTokens,
        reservedCostInr: input.repairReserveCostInr
      };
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
