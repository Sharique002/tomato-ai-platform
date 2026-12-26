import { Hono } from "hono";
import {
  ChatCompletionRequestSchema,
  EmbeddingRequestSchema,
  HealthResponseSchema,
  createOpenAiError,
  type HealthResponse
} from "@tomato-ai/contracts";
import {
  ProviderRegistry,
  createCloudflareWorkersAiAdapterSkeleton,
  createGroqAdapterSkeleton
} from "@tomato-ai/providers";
import {
  resolveGatewayEnvironment,
  type GatewayHonoEnv
} from "./env";
import { requestIdMiddleware } from "./middleware/request-id";

export const DEFAULT_SERVICE_VERSION = "0.1.0";

export const IMPLEMENTED_CAPABILITIES = [
  "health",
  "request-id",
  "openai-error-envelope",
  "request-schema-validation",
  "provider-adapter-interfaces"
] as const;

export const NOT_IMPLEMENTED_CAPABILITIES = [
  "team-auth-and-api-keys",
  "tenant-isolation-rls",
  "rate-limiting-and-quotas",
  "provider-routing-and-fallback",
  "groq-http-adapter",
  "cloudflare-workers-ai-invocation",
  "semantic-cache-pgvector",
  "usage-metering-and-observability"
] as const;

export interface CreateAppOptions {
  registry?: ProviderRegistry;
}

export function createDefaultProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry()
    .register(createGroqAdapterSkeleton())
    .register(createCloudflareWorkersAiAdapterSkeleton());
}

export function createApp(options: CreateAppOptions = {}) {
  const registry = options.registry ?? createDefaultProviderRegistry();
  const app = new Hono<GatewayHonoEnv>();

  app.use("*", requestIdMiddleware);

  app.get("/", (c) => {
    const version = c.env?.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION;
    return c.json({
      service: "tomato-ai-gateway",
      version,
      status: "foundation_skeleton",
      providersRegistered: registry.list().map((adapter) => ({
        id: adapter.id,
        capabilities: adapter.capabilities,
        implemented: false
      })),
      endpoints: {
        health: "GET /health",
        models: "GET /v1/models (501 not implemented)",
        chatCompletions: "POST /v1/chat/completions (validates schema; 501 not implemented)",
        embeddings: "POST /v1/embeddings (validates schema; 501 not implemented)"
      }
    });
  });

  app.get("/health", (c) => {
    const payload: HealthResponse = HealthResponseSchema.parse({
      status: "ok",
      service: "tomato-ai-gateway",
      version: c.env?.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION,
      environment: resolveGatewayEnvironment(c.env?.ENVIRONMENT),
      timestamp: new Date().toISOString(),
      capabilities: {
        implemented: [...IMPLEMENTED_CAPABILITIES],
        notImplemented: [...NOT_IMPLEMENTED_CAPABILITIES]
      }
    });

    return c.json(payload, 200);
  });

  app.get("/v1/models", (c) => {
    return c.json(
      createOpenAiError(
        "Model listing is not implemented yet. This repository currently provides the foundation skeleton only.",
        "not_implemented_error",
        "models_not_implemented"
      ),
      501
    );
  });

  app.post("/v1/chat/completions", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        createOpenAiError(
          "Request body must be valid JSON.",
          "invalid_request_error",
          "invalid_json"
        ),
        400
      );
    }

    const parsed = ChatCompletionRequestSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const param =
        firstIssue && firstIssue.path.length > 0
          ? firstIssue.path.join(".")
          : null;
      return c.json(
        createOpenAiError(
          firstIssue?.message ?? "Invalid chat completion request payload.",
          "invalid_request_error",
          "schema_validation_failed",
          param
        ),
        400
      );
    }

    return c.json(
      createOpenAiError(
        `Chat completions execution for model "${parsed.data.model}" is not implemented yet.`,
        "not_implemented_error",
        "chat_completions_not_implemented"
      ),
      501
    );
  });

  app.post("/v1/embeddings", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        createOpenAiError(
          "Request body must be valid JSON.",
          "invalid_request_error",
          "invalid_json"
        ),
        400
      );
    }

    const parsed = EmbeddingRequestSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const param =
        firstIssue && firstIssue.path.length > 0
          ? firstIssue.path.join(".")
          : null;
      return c.json(
        createOpenAiError(
          firstIssue?.message ?? "Invalid embeddings request payload.",
          "invalid_request_error",
          "schema_validation_failed",
          param
        ),
        400
      );
    }

    return c.json(
      createOpenAiError(
        `Embeddings execution for model "${parsed.data.model}" is not implemented yet.`,
        "not_implemented_error",
        "embeddings_not_implemented"
      ),
      501
    );
  });

  app.notFound((c) => {
    return c.json(
      createOpenAiError(
        `Route ${c.req.method} ${c.req.path} was not found.`,
        "not_found_error",
        "route_not_found"
      ),
      404
    );
  });

  app.onError((_err, c) => {
    return c.json(
      createOpenAiError(
        "An unexpected internal error occurred.",
        "api_error",
        "internal_error"
      ),
      500
    );
  });

  return app;
}
