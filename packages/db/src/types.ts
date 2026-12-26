import type {
  ProviderId,
  ProviderMeteringMetadata,
  RoutingPolicy,
  TeamPolicy
} from "@tomato-ai/contracts";

export const DEFAULT_TEAM_RPM_LIMIT = 60;
export const DEFAULT_TEAM_TOKEN_BUDGET = 1_000_000;
export const DEFAULT_TEAM_BUDGET_INR = "500.0000";
export const DEFAULT_TEAM_ROUTING_POLICY: RoutingPolicy = "balanced";
export const DEFAULT_TEAM_PROVIDER: ProviderId = "groq";

export function getUtcMinuteWindow(nowMs = Date.now()): {
  windowStartIso: string;
  resetEpochSeconds: number;
  retryAfterSeconds: number;
} {
  const windowStartMs = Math.floor(nowMs / 60_000) * 60_000;
  const resetEpochSeconds = Math.floor(windowStartMs / 1000) + 60;
  const nowSeconds = Math.floor(nowMs / 1000);
  return {
    windowStartIso: new Date(windowStartMs).toISOString(),
    resetEpochSeconds,
    retryAfterSeconds: Math.max(1, resetEpochSeconds - nowSeconds)
  };
}

export function getUtcMonthPeriodStart(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}-01`;
}

export interface TeamRecord {
  readonly id: string;
  readonly name: string;
  readonly rpmLimit: number;
  readonly tokenBudget: number;
  readonly budgetInr: string;
  readonly blockedTopics: string[];
  readonly routingPolicy: RoutingPolicy;
  readonly defaultProvider: ProviderId;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ApiKeyMetadataRecord {
  readonly id: string;
  readonly teamId: string;
  readonly keyPrefix: string;
  readonly rpmLimit: number;
  readonly active: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface ProvisionTeamInput {
  readonly name?: string;
  readonly rpmLimit?: number;
  readonly keyRpmLimit?: number;
  readonly tokenBudget?: number;
  readonly budgetInr?: number | string;
  readonly blockedTopics?: string[];
  readonly routingPolicy?: RoutingPolicy;
  readonly defaultProvider?: ProviderId;
}

export interface ProvisionTeamResult {
  readonly teamId: string;
  readonly apiKeyId: string;
  readonly keyPrefix: string;
  /** Returned exactly once upon provisioning. Never persisted or logged. */
  readonly apiKey: string;
  readonly policy: TeamPolicy;
  readonly createdAt: string;
}

export type AuthLookupResult =
  | {
      readonly status: "authenticated";
      readonly teamId: string;
      readonly apiKeyId: string;
      readonly keyPrefix: string;
      readonly keyRpmLimit: number;
      readonly policy: TeamPolicy;
    }
  | { readonly status: "invalid" }
  | { readonly status: "revoked" };

export interface RpmCheckResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetEpochSeconds: number;
  readonly retryAfterSeconds: number;
}

export interface BudgetReservationInput {
  readonly teamId: string;
  readonly apiKeyId: string;
  readonly requestId: string;
  readonly stream: boolean;
  readonly reserveTokens: number;
  readonly reserveCostInr: string;
  readonly enforceInr: boolean;
  readonly pricingSource?: string;
  readonly pricingEffectiveDate?: string;
  readonly exchangeRateUsdToInr?: string;
  readonly nowMs?: number;
}

export type BudgetReservationResult =
  | {
      readonly allowed: true;
      readonly ledgerId: string;
      readonly periodStart: string;
      readonly reservedTokens: number;
      readonly reservedCostInr: string;
    }
  | {
      readonly allowed: false;
      readonly reason: "team_token_budget_exceeded" | "team_spend_budget_exceeded";
      readonly periodStart: string;
      readonly limit: string;
      readonly used: string;
      readonly reserved: string;
    };

export type UsageSettlementOutcome =
  | "completed"
  | "completed_usage_unavailable"
  | "failed"
  | "cancelled";

export interface UsageSettlementInput {
  readonly teamId: string;
  readonly ledgerId: string;
  readonly outcome: UsageSettlementOutcome;
  readonly provider?: ProviderId;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly estimatedCostInr?: string;
  readonly pricingSource?: string;
  readonly pricingEffectiveDate?: string;
  readonly exchangeRateUsdToInr?: string;
  readonly providerMetering?: ProviderMeteringMetadata;
  readonly errorCode?: string;
  readonly unavailableEstimateTokens?: number;
  readonly unavailableEstimateCostInr?: string;
}

export interface SettleAndReserveRepairInput {
  readonly teamId: string;
  readonly apiKeyId: string;
  readonly gen1Settlement: UsageSettlementInput;
  readonly repairRequestId: string;
  readonly repairReserveTokens: number;
  readonly repairReserveCostInr: string;
  readonly enforceInr: boolean;
  readonly repairPricingSource?: string;
  readonly repairPricingEffectiveDate?: string;
  readonly repairExchangeRateUsdToInr?: string;
}

export type SettleAndReserveRepairResult =
  | {
      readonly settled: true;
      readonly allowed: true;
      readonly repairLedgerId: string;
      readonly periodStart: string;
      readonly reservedTokens: number;
      readonly reservedCostInr: string;
    }
  | {
      readonly settled: boolean;
      readonly allowed: false;
      readonly reason:
        | "team_token_budget_exceeded"
        | "team_spend_budget_exceeded"
        | "ledger_not_reserved";
      readonly periodStart: string;
      readonly limit: string;
      readonly used: string;
      readonly reserved: string;
    };

export interface TeamUsagePeriodRecord {
  readonly teamId: string;
  readonly periodStart: string;
  readonly tokensUsed: number;
  readonly estimatedTokensUsed: number;
  readonly tokensReserved: number;
  readonly spendInr: string;
  readonly estimatedSpendInr: string;
  readonly spendReservedInr: string;
}

export type AccountingSource =
  | "pending"
  | "provider_reported"
  | "reservation_estimate"
  | "released";

export interface UsageLedgerRecord {
  readonly id: string;
  readonly requestId: string;
  readonly teamId: string;
  readonly apiKeyId: string;
  readonly periodStart: string;
  readonly provider: ProviderId | null;
  readonly model: string | null;
  readonly stream: boolean;
  readonly status: "reserved" | UsageSettlementOutcome;
  readonly reservedTokens: number;
  readonly reservedCostInr: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly estimatedCostInr: string | null;
  readonly estimatedTokens: number | null;
  readonly estimatedUsageCostInr: string | null;
  readonly accountingSource: AccountingSource;
  readonly overageTokens: number;
  readonly overageCostInr: string;
  readonly costIsEstimate: boolean;
  readonly pricingSource: string | null;
  readonly pricingEffectiveDate: string | null;
  readonly exchangeRateUsdToInr: string | null;
  readonly providerMetering: ProviderMeteringMetadata | null;
  readonly usageAvailable: boolean;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

export interface TeamRepository {
  provisionTeam(input?: ProvisionTeamInput): Promise<ProvisionTeamResult>;
  authenticateApiKeyHash(keyHash: string): Promise<AuthLookupResult>;
  getTeamById(teamId: string): Promise<TeamRecord | null>;
  listApiKeysForTeam(teamId: string): Promise<ApiKeyMetadataRecord[]>;
  revokeApiKey(teamId: string, apiKeyId: string): Promise<boolean>;
  consumeApiKeyRpm(
    teamId: string,
    apiKeyId: string,
    rpmLimit: number,
    nowMs?: number
  ): Promise<RpmCheckResult>;
  reserveTeamBudget(input: BudgetReservationInput): Promise<BudgetReservationResult>;
  settleUsage(input: UsageSettlementInput): Promise<boolean>;
  settleAndReserveRepair(
    input: SettleAndReserveRepairInput
  ): Promise<SettleAndReserveRepairResult>;
  getUsagePeriod(
    teamId: string,
    periodStart?: string
  ): Promise<TeamUsagePeriodRecord | null>;
  listUsageLedger(teamId: string): Promise<UsageLedgerRecord[]>;
}
