import { z } from "zod";
import {
  resolveMaxCompletionTokens,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type EmbeddingRequest,
  type EmbeddingResponse,
  type ProviderCapabilities,
  type ProviderHealthStatus
} from "@tomato-ai/contracts";
import { NotImplementedProviderError, ProviderAdapterError } from "./errors";
import {
  createTimeoutAbortHandle,
  extractUpstreamRequestId,
  mapAbortOrNetworkError,
  normalizeProviderHttpError
} from "./http";
import { normalizeChatCompletionResponse } from "./normalize";
import { openOpenAiSseStream } from "./sse";
import type {
  EmbeddingProviderAdapter,
  LlmProviderAdapter,
  ProviderAdapterOptions,
  ProviderAdapterResult,
  ProviderRequestContext,
  ProviderStreamResult
} from "./types";

export const CLOUDFLARE_DEFAULT_CHAT_MODEL = "@cf/zai-org/glm-4.7-flash";
export const CLOUDFLARE_DEFAULT_EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";

/**
 * Minimal runtime-agnostic structural interface matching Cloudflare Workers' Ai binding.
 * Kept for future direct-binding support without pulling Worker globals into shared packages.
 */
export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export const CloudflareWorkersAiConfigSchema = z.object({
  baseUrl: z.url().default("https://api.cloudflare.com/client/v4"),
  accountId: z.string().min(1).optional(),
  apiToken: z.string().min(1).optional(),
  defaultChatModel: z.string().min(1).default(CLOUDFLARE_DEFAULT_CHAT_MODEL),
  defaultEmbeddingModel: z.string().min(1).default(CLOUDFLARE_DEFAULT_EMBEDDING_MODEL),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  enableThinking: z.boolean().default(false)
});
export type CloudflareWorkersAiConfig = z.infer<
  typeof CloudflareWorkersAiConfigSchema
>;

export const CLOUDFLARE_WORKERS_AI_CAPABILITIES: ProviderCapabilities = {
  chatCompletions: true,
  streaming: true,
  embeddings: true,
  toolCalling: true,
  jsonMode: true
};

export interface CloudflareWorkersAiAdapter
  extends LlmProviderAdapter,
    EmbeddingProviderAdapter {
  readonly id: "cloudflare-workers-ai";
  readonly config: Readonly<CloudflareWorkersAiConfig>;
}

export function buildCloudflareEndpointUrl(
  baseUrl: string,
  accountId: string
): string {
  return `${baseUrl.replace(/\/+$/, "")}/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`;
}

export function buildCloudflareRequestBody(
  request: ChatCompletionRequest,
  config: Readonly<CloudflareWorkersAiConfig>,
  streamOverride?: boolean
): Record<string, unknown> {
  const model = request.model || config.defaultChatModel;
  const stream = streamOverride ?? request.stream ?? false;
  const maxTokens = resolveMaxCompletionTokens(request);

  const body: Record<string, unknown> = {
    model,
    messages: request.messages,
    stream
  };

  if (stream && request.stream_options !== undefined) {
    body.stream_options = request.stream_options;
  }
  if (maxTokens !== undefined) {
    body.max_tokens = maxTokens;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.top_p !== undefined) {
    body.top_p = request.top_p;
  }
  if (request.stop !== undefined) {
    body.stop = request.stop;
  }
  if (request.user !== undefined) {
    body.user = request.user;
  }
  if (request.tools !== undefined) {
    body.tools = request.tools;
  }
  if (request.tool_choice !== undefined) {
    body.tool_choice = request.tool_choice;
  }
  if (request.parallel_tool_calls !== undefined) {
    body.parallel_tool_calls = request.parallel_tool_calls;
  }

  // Verified Cloudflare model-specific setting for @cf/zai-org/glm-4.7-flash.
  // Never applied to Groq or unrelated models.
  if (model === CLOUDFLARE_DEFAULT_CHAT_MODEL) {
    body.chat_template_kwargs = {
      enable_thinking: config.enableThinking
    };
  }

  return body;
}

export function createCloudflareWorkersAiAdapter(
  input: Partial<CloudflareWorkersAiConfig> = {},
  options: ProviderAdapterOptions = {}
): CloudflareWorkersAiAdapter {
  const config = Object.freeze(CloudflareWorkersAiConfigSchema.parse(input));
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const requireCredentials = (): { accountId: string; apiToken: string; url: string } => {
    if (!config.accountId || !config.apiToken) {
      throw new ProviderAdapterError(
        "cloudflare-workers-ai",
        'Provider "cloudflare-workers-ai" is not configured in this environment.',
        "provider_not_configured",
        503,
        false
      );
    }
    return {
      accountId: config.accountId,
      apiToken: config.apiToken,
      url: buildCloudflareEndpointUrl(config.baseUrl, config.accountId)
    };
  };

  return {
    id: "cloudflare-workers-ai",
    capabilities: CLOUDFLARE_WORKERS_AI_CAPABILITIES,
    config,

    async chatCompletion(
      request: ChatCompletionRequest,
      context: ProviderRequestContext
    ): Promise<ProviderAdapterResult<ChatCompletionResponse>> {
      const { apiToken, url } = requireCredentials();
      const startedAt = Date.now();
      const timeoutMs = context.timeoutMs ?? config.timeoutMs;
      const abortHandle = createTimeoutAbortHandle(timeoutMs, context.signal);
      const secrets = [apiToken];

      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiToken}`
          },
          body: JSON.stringify(buildCloudflareRequestBody(request, config, false)),
          signal: abortHandle.signal
        });

        if (!res.ok) {
          const text = await res.text();
          throw normalizeProviderHttpError(
            "cloudflare-workers-ai",
            res.status,
            text,
            res.headers,
            secrets
          );
        }

        let payload: unknown;
        try {
          payload = await res.json();
        } catch (err) {
          throw new ProviderAdapterError(
            "cloudflare-workers-ai",
            "Cloudflare Workers AI returned invalid JSON.",
            "invalid_provider_response",
            502,
            false,
            { cause: err }
          );
        }

        const normalized = normalizeChatCompletionResponse(
          "cloudflare-workers-ai",
          payload,
          request.model || config.defaultChatModel,
          res.headers
        );

        return {
          data: normalized.response,
          meta: {
            provider: "cloudflare-workers-ai",
            upstreamRequestId: extractUpstreamRequestId(res.headers),
            latencyMs: Date.now() - startedAt,
            metering: normalized.metering,
            reasoningPresent: normalized.reasoningPresent,
            reasoningOnly: normalized.reasoningOnly
          }
        };
      } catch (err) {
        throw mapAbortOrNetworkError(
          "cloudflare-workers-ai",
          err,
          abortHandle,
          secrets
        );
      } finally {
        abortHandle.cleanup();
      }
    },

    async chatCompletionStream(
      request: ChatCompletionRequest,
      context: ProviderRequestContext
    ): Promise<ProviderStreamResult> {
      const { apiToken, url } = requireCredentials();
      const startedAt = Date.now();
      const timeoutMs = context.timeoutMs ?? config.timeoutMs;
      const abortHandle = createTimeoutAbortHandle(timeoutMs, context.signal);
      const secrets = [apiToken];

      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            authorization: `Bearer ${apiToken}`
          },
          body: JSON.stringify(buildCloudflareRequestBody(request, config, true)),
          signal: abortHandle.signal
        });
      } catch (err) {
        abortHandle.cleanup();
        throw mapAbortOrNetworkError(
          "cloudflare-workers-ai",
          err,
          abortHandle,
          secrets
        );
      }

      if (!res.ok) {
        let text = "";
        try {
          text = await res.text();
        } finally {
          abortHandle.cleanup();
        }
        throw normalizeProviderHttpError(
          "cloudflare-workers-ai",
          res.status,
          text,
          res.headers,
          secrets
        );
      }

      const stream = await openOpenAiSseStream({
        provider: "cloudflare-workers-ai",
        response: res,
        abortHandle,
        secrets,
        onComplete: context.onStreamComplete
      });

      return {
        stream,
        meta: {
          provider: "cloudflare-workers-ai",
          upstreamRequestId: extractUpstreamRequestId(res.headers),
          latencyMs: Date.now() - startedAt
        }
      };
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
      if (!config.accountId || !config.apiToken) {
        return {
          provider: "cloudflare-workers-ai",
          status: "unconfigured",
          detail:
            "CLOUDFLARE_ACCOUNT_ID and/or CLOUDFLARE_API_TOKEN is not configured."
        };
      }
      return {
        provider: "cloudflare-workers-ai",
        status: "configured",
        detail: `Cloudflare Workers AI REST adapter configured for default model ${config.defaultChatModel}.`
      };
    }
  };
}
