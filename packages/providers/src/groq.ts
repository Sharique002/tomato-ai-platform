import { z } from "zod";
import {
  resolveMaxCompletionTokens,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ProviderCapabilities,
  type ProviderHealthStatus
} from "@tomato-ai/contracts";
import { ProviderAdapterError } from "./errors";
import {
  createTimeoutAbortHandle,
  extractUpstreamRequestId,
  mapAbortOrNetworkError,
  normalizeProviderHttpError
} from "./http";
import { normalizeChatCompletionResponse } from "./normalize";
import { openOpenAiSseStream } from "./sse";
import type {
  LlmProviderAdapter,
  ProviderAdapterOptions,
  ProviderAdapterResult,
  ProviderRequestContext,
  ProviderStreamResult
} from "./types";

export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-20b";

export const GroqAdapterConfigSchema = z.object({
  baseUrl: z.url().default("https://api.groq.com/openai/v1"),
  apiKey: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  defaultModel: z.string().min(1).default(GROQ_DEFAULT_MODEL),
  reasoningEffort: z.enum(["low", "medium", "high"]).default("low"),
  includeReasoning: z.boolean().default(false)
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

export function buildGroqRequestBody(
  request: ChatCompletionRequest,
  config: Readonly<GroqAdapterConfig>,
  streamOverride?: boolean
): Record<string, unknown> {
  const model = request.model || config.defaultModel;
  const stream = streamOverride ?? request.stream ?? false;
  const maxCompletionTokens = resolveMaxCompletionTokens(request);

  const body: Record<string, unknown> = {
    model,
    messages: request.messages,
    stream
  };

  if (stream && request.stream_options !== undefined) {
    body.stream_options = request.stream_options;
  }
  if (maxCompletionTokens !== undefined) {
    body.max_completion_tokens = maxCompletionTokens;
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
  if (request.response_format !== undefined) {
    body.response_format = request.response_format;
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

  // Verified Groq defaults for openai/gpt-oss-20b.
  if (model === GROQ_DEFAULT_MODEL) {
    body.reasoning_effort = config.reasoningEffort;
    body.include_reasoning = config.includeReasoning;
  }

  return body;
}

function buildGroqEndpointUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

export function createGroqAdapter(
  input: Partial<GroqAdapterConfig> = {},
  options: ProviderAdapterOptions = {}
): GroqAdapter {
  const config = Object.freeze(GroqAdapterConfigSchema.parse(input));
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const endpointUrl = buildGroqEndpointUrl(config.baseUrl);

  const requireApiKey = (): string => {
    if (!config.apiKey) {
      throw new ProviderAdapterError(
        "groq",
        'Provider "groq" is not configured in this environment.',
        "provider_not_configured",
        503,
        false
      );
    }
    return config.apiKey;
  };

  return {
    id: "groq",
    capabilities: GROQ_CAPABILITIES,
    config,

    async chatCompletion(
      request: ChatCompletionRequest,
      context: ProviderRequestContext
    ): Promise<ProviderAdapterResult<ChatCompletionResponse>> {
      const apiKey = requireApiKey();
      const startedAt = Date.now();
      const timeoutMs = context.timeoutMs ?? config.timeoutMs;
      const abortHandle = createTimeoutAbortHandle(timeoutMs, context.signal);
      const secrets = [apiKey];

      try {
        const res = await fetchFn(endpointUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify(buildGroqRequestBody(request, config, false)),
          signal: abortHandle.signal
        });

        if (!res.ok) {
          const text = await res.text();
          throw normalizeProviderHttpError(
            "groq",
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
            "groq",
            "Groq returned invalid JSON.",
            "invalid_provider_response",
            502,
            false,
            { cause: err }
          );
        }

        const normalized = normalizeChatCompletionResponse(
          "groq",
          payload,
          request.model || config.defaultModel,
          res.headers
        );

        return {
          data: normalized.response,
          meta: {
            provider: "groq",
            upstreamRequestId: extractUpstreamRequestId(res.headers),
            latencyMs: Date.now() - startedAt,
            metering: normalized.metering,
            reasoningPresent: normalized.reasoningPresent,
            reasoningOnly: normalized.reasoningOnly
          }
        };
      } catch (err) {
        throw mapAbortOrNetworkError("groq", err, abortHandle, secrets);
      } finally {
        abortHandle.cleanup();
      }
    },

    async chatCompletionStream(
      request: ChatCompletionRequest,
      context: ProviderRequestContext
    ): Promise<ProviderStreamResult> {
      const apiKey = requireApiKey();
      const startedAt = Date.now();
      const timeoutMs = context.timeoutMs ?? config.timeoutMs;
      const abortHandle = createTimeoutAbortHandle(timeoutMs, context.signal);
      const secrets = [apiKey];

      let res: Response;
      try {
        res = await fetchFn(endpointUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify(buildGroqRequestBody(request, config, true)),
          signal: abortHandle.signal
        });
      } catch (err) {
        abortHandle.cleanup();
        throw mapAbortOrNetworkError("groq", err, abortHandle, secrets);
      }

      if (!res.ok) {
        let text = "";
        try {
          text = await res.text();
        } finally {
          abortHandle.cleanup();
        }
        throw normalizeProviderHttpError(
          "groq",
          res.status,
          text,
          res.headers,
          secrets
        );
      }

      const stream = await openOpenAiSseStream({
        provider: "groq",
        response: res,
        abortHandle,
        secrets,
        onComplete: context.onStreamComplete
      });

      return {
        stream,
        meta: {
          provider: "groq",
          upstreamRequestId: extractUpstreamRequestId(res.headers),
          latencyMs: Date.now() - startedAt
        }
      };
    },

    async healthCheck(): Promise<ProviderHealthStatus> {
      if (!config.apiKey) {
        return {
          provider: "groq",
          status: "unconfigured",
          detail: "GROQ_API_KEY is not configured."
        };
      }
      return {
        provider: "groq",
        status: "configured",
        detail: `Groq adapter configured for default model ${config.defaultModel}.`
      };
    }
  };
}
