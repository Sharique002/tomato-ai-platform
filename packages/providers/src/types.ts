import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  ProviderCapabilities,
  ProviderHealthStatus,
  ProviderId,
  TenantContext
} from "@tomato-ai/contracts";

/**
 * Runtime-agnostic structural subset of standard AbortSignal so shared packages
 * avoid depending on DOM or Node-only global type definitions.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { once?: boolean }
  ): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface ProviderRequestContext {
  readonly tenant: TenantContext;
  readonly signal?: AbortSignalLike;
  readonly timeoutMs?: number;
}

export interface ProviderResultMetadata {
  readonly provider: ProviderId;
  readonly upstreamRequestId?: string;
  readonly latencyMs: number;
}

export interface ProviderAdapterResult<T> {
  readonly data: T;
  readonly meta: ProviderResultMetadata;
}

export interface BaseProviderAdapter {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  healthCheck(context?: Partial<ProviderRequestContext>): Promise<ProviderHealthStatus>;
}

export interface LlmProviderAdapter extends BaseProviderAdapter {
  chatCompletion(
    request: ChatCompletionRequest,
    context: ProviderRequestContext
  ): Promise<ProviderAdapterResult<ChatCompletionResponse>>;
}

export interface EmbeddingProviderAdapter extends BaseProviderAdapter {
  createEmbedding(
    request: EmbeddingRequest,
    context: ProviderRequestContext
  ): Promise<ProviderAdapterResult<EmbeddingResponse>>;
}

export type RegisteredProviderAdapter =
  | LlmProviderAdapter
  | EmbeddingProviderAdapter
  | (LlmProviderAdapter & EmbeddingProviderAdapter);

export function isLlmProviderAdapter(
  adapter: RegisteredProviderAdapter
): adapter is LlmProviderAdapter {
  return "chatCompletion" in adapter && adapter.capabilities.chatCompletions;
}

export function isEmbeddingProviderAdapter(
  adapter: RegisteredProviderAdapter
): adapter is EmbeddingProviderAdapter {
  return "createEmbedding" in adapter && adapter.capabilities.embeddings;
}
