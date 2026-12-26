import { z } from "zod";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  ProviderCapabilities,
  ProviderHealthStatus
} from "@tomato-ai/contracts";
import { NotImplementedProviderError } from "./errors";
import type {
  EmbeddingProviderAdapter,
  LlmProviderAdapter,
  ProviderAdapterResult,
  ProviderRequestContext
} from "./types";

/**
 * Minimal runtime-agnostic structural interface matching Cloudflare Workers' Ai binding.
 * Allows unit testing without pulling Worker globals into shared packages.
 */
export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export const CloudflareWorkersAiConfigSchema = z.object({
  defaultChatModel: z.string().min(1).default("@cf/meta/llama-3.1-8b-instruct"),
  defaultEmbeddingModel: z.string().min(1).default("@cf/baai/bge-small-en-v1.5"),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000)
});
export type CloudflareWorkersAiConfig = z.infer<
  typeof CloudflareWorkersAiConfigSchema
>;

export const CLOUDFLARE_WORKERS_AI_CAPABILITIES: ProviderCapabilities = {
  chatCompletions: true,
  streaming: true,
  embeddings: true,
  toolCalling: false,
  jsonMode: true
};

export interface CloudflareWorkersAiAdapter
  extends LlmProviderAdapter,
    EmbeddingProviderAdapter {
  readonly id: "cloudflare-workers-ai";
  readonly config: Readonly<CloudflareWorkersAiConfig>;
}

/**
 * Foundation-phase skeleton only.
 * Does NOT invoke Workers AI bindings or external APIs yet.
 */
export function createCloudflareWorkersAiAdapterSkeleton(
  input: Partial<CloudflareWorkersAiConfig> = {},
  _binding?: WorkersAiBinding
): CloudflareWorkersAiAdapter {
  const config = Object.freeze(CloudflareWorkersAiConfigSchema.parse(input));

  return {
    id: "cloudflare-workers-ai",
    capabilities: CLOUDFLARE_WORKERS_AI_CAPABILITIES,
    config,
    async chatCompletion(
      _request: ChatCompletionRequest,
      _context: ProviderRequestContext
    ): Promise<ProviderAdapterResult<ChatCompletionResponse>> {
      throw new NotImplementedProviderError(
        "cloudflare-workers-ai",
        "chatCompletion"
      );
    },
    async createEmbedding(
      _request: EmbeddingRequest,
      _context: ProviderRequestContext
    ): Promise<ProviderAdapterResult<EmbeddingResponse>> {
      throw new NotImplementedProviderError(
        "cloudflare-workers-ai",
        "createEmbedding"
      );
    },
    async healthCheck(): Promise<ProviderHealthStatus> {
      return {
        provider: "cloudflare-workers-ai",
        status: "not_implemented",
        detail:
          "Cloudflare Workers AI adapter binding invocation is not implemented in this phase."
      };
    }
  };
}
