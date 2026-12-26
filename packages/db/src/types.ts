import type { ProviderId, RoutingPolicy, TeamPolicy } from "@tomato-ai/contracts";

export const DEFAULT_TEAM_RPM_LIMIT = 60;
export const DEFAULT_TEAM_BUDGET_INR = "500.0000";
export const DEFAULT_TEAM_ROUTING_POLICY: RoutingPolicy = "balanced";
export const DEFAULT_TEAM_PROVIDER: ProviderId = "groq";

export interface TeamRecord {
  readonly id: string;
  readonly name: string;
  readonly rpmLimit: number;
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
  readonly active: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface ProvisionTeamInput {
  readonly name?: string;
  readonly rpmLimit?: number;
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
      readonly policy: TeamPolicy;
    }
  | { readonly status: "invalid" }
  | { readonly status: "revoked" };

export interface TeamRepository {
  provisionTeam(input?: ProvisionTeamInput): Promise<ProvisionTeamResult>;
  authenticateApiKeyHash(keyHash: string): Promise<AuthLookupResult>;
  getTeamById(teamId: string): Promise<TeamRecord | null>;
  listApiKeysForTeam(teamId: string): Promise<ApiKeyMetadataRecord[]>;
  revokeApiKey(teamId: string, apiKeyId: string): Promise<boolean>;
}
