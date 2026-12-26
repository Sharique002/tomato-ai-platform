import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  ProviderCapabilities,
  ProviderHealthStatus,
  ProviderId,
  ProviderMeteringMetadata,
  TenantContext,
  TokenUsage
} from "@tomato-ai/contracts";

/**
 * Runtime-agnostic structural subset of standard AbortSignal so callers in
 * Node.js 22 and Cloudflare Workers stay decoupled from DOM-only globals.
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

export interface SseStreamFinalReport {
  readonly provider: ProviderId;
  readonly model?: string;
  readonly outcome: "completed" | "error" | "cancelled";
  readonly usage?: TokenUsage;
  readonly metering?: ProviderMeteringMetadata;
  readonly errorCode?: string;
}

export interface ProviderRequestContext {
  readonly tenant: TenantContext;
  readonly signal?: AbortSignalLike;
  readonly timeoutMs?: number;
  readonly onStreamComplete?: (report: SseStreamFinalReport) => void | Promise<void>;
}

export interface ProviderResultMetadata {
  readonly provider: ProviderId;
  readonly upstreamRequestId?: string;
  readonly latencyMs: number;
  readonly metering?: ProviderMeteringMetadata;
  readonly reasoningPresent?: boolean;
  readonly reasoningOnly?: boolean;
}

export interface ProviderAdapterResult<T> {
  readonly data: T;
  readonly meta: ProviderResultMetadata;
}

export interface ProviderStreamResult {
  readonly stream: ReadableStream<Uint8Array>;
  readonly meta: ProviderResultMetadata;
}

export interface ProviderAdapterOptions {
  readonly fetchImpl?: typeof fetch;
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
  chatCompletionStream(
    request: ChatCompletionRequest,
    context: ProviderRequestContext
  ): Promise<ProviderStreamResult>;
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
