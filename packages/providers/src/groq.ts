import { z } from "zod";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderCapabilities,
  ProviderHealthStatus
} from "@tomato-ai/contracts";
import { NotImplementedProviderError } from "./errors";
import type {
  LlmProviderAdapter,
  ProviderAdapterResult,
  ProviderRequestContext
} from "./types";

export const GroqAdapterConfigSchema = z.object({
  baseUrl: z.url().default("https://api.groq.com/openai/v1"),
  apiKey: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  defaultModel: z.string().min(1).default("llama-3.1-8b-instant")
});
export type GroqAdapterConfig = z.infer<typeof GroqAdapterConfigSchema>;

export const GROQ_CAPABILITIES: ProviderCapabilities = {
  chatCompletions: true,
  streaming: true,
  embeddings: false,
  toolCalling: true,
  jsonMode: true
};

export interface GroqAdapter extends LlmProviderAdapter {
  readonly id: "groq";
  readonly config: Readonly<GroqAdapterConfig>;
}

/**
 * Foundation-phase skeleton only.
 * Does NOT call Groq's external API or consume API quota yet.
 */
export function createGroqAdapterSkeleton(
  input: Partial<GroqAdapterConfig> = {}
): GroqAdapter {
  const config = Object.freeze(GroqAdapterConfigSchema.parse(input));

  return {
    id: "groq",
    capabilities: GROQ_CAPABILITIES,
    config,
    async chatCompletion(
      _request: ChatCompletionRequest,
      _context: ProviderRequestContext
    ): Promise<ProviderAdapterResult<ChatCompletionResponse>> {
      throw new NotImplementedProviderError("groq", "chatCompletion");
    },
    async healthCheck(): Promise<ProviderHealthStatus> {
      return {
        provider: "groq",
        status: "not_implemented",
        detail: "Groq upstream adapter HTTP client is not implemented in this phase."
      };
    }
  };
}
