import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ChatCompletionRequestSchema,
  EmbeddingRequestSchema,
  EvalProvidersResponseSchema,
  EvalTeamRequestSchema,
  EvalTeamResponseSchema,
  HealthResponseSchema,
  SUPPORTED_PROVIDER_IDS,
  createOpenAiError,
  type HealthResponse,
  type TenantContext
} from "@tomato-ai/contracts";
import {
  createPostgresTeamRepository,
  extractBearerToken,
  hashApiKey,
  isValidApiKeyFormat,
  type TeamRepository
} from "@tomato-ai/db";
import {
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  GROQ_DEFAULT_MODEL,
  ProviderAdapterError,
  ProviderRegistry,
  createCloudflareWorkersAiAdapter,
  createGroqAdapter,
  isLlmProviderAdapter
} from "@tomato-ai/providers";
import {
  isEvalEndpointsEnabled,
  resolveDatabaseConnectionString,
  resolveGatewayEnvironment,
  resolveTimeoutMs,
  type GatewayBindings,
  type GatewayHonoEnv
} from "./env";
import { REQUEST_ID_HEADER, requestIdMiddleware } from "./middleware/request-id";
import { resolveModelForTeam } from "./routing";

export const DEFAULT_SERVICE_VERSION = "0.1.0";

export const IMPLEMENTED_CAPABILITIES = [
  "health",
  "request-id",
  "openai-error-envelope",
  "request-schema-validation",
  "provider-adapter-interfaces",
  "groq-chat-adapter",
  "cloudflare-workers-ai-rest-adapter",
  "chat-completions-endpoint",
  "chat-completions-streaming-sse",
  "chat-completions-tool-calling",
  "team-auth-and-api-keys",
  "persistent-team-provisioning",
  "tenant-isolation-rls",
  "team-policy-auto-model-routing"
] as const;

export const NOT_IMPLEMENTED_CAPABILITIES = [
  "rate-limiting-and-quotas",
  "provider-routing-and-fallback",
  "circuit-breaker-and-retries",
  "embeddings-endpoint",
  "models-endpoint",
  "semantic-cache-pgvector",
  "usage-metering-and-billing",
  "prompt-evaluation",
  "admin-dashboard"
] as const;

export interface CreateAppOptions {
  registry?: ProviderRegistry;
  fetchImpl?: typeof fetch;
  teamRepository?: TeamRepository;
}

export function createDefaultProviderRegistry(
  env: GatewayBindings = {},
  fetchImpl?: typeof fetch
): ProviderRegistry {
  const timeoutMs = resolveTimeoutMs(env.PROVIDER_TIMEOUT_MS);
  const adapterOptions = fetchImpl ? { fetchImpl } : {};

  return new ProviderRegistry()
    .register(
      createGroqAdapter(
        {
          baseUrl: env.GROQ_BASE_URL || undefined,
          apiKey: env.GROQ_API_KEY || undefined,
          defaultModel: env.GROQ_MODEL || GROQ_DEFAULT_MODEL,
          timeoutMs
        },
        adapterOptions
      )
    )
    .register(
      createCloudflareWorkersAiAdapter(
        {
          baseUrl: env.CLOUDFLARE_AI_BASE_URL || undefined,
          accountId: env.CLOUDFLARE_ACCOUNT_ID || undefined,
          apiToken: env.CLOUDFLARE_API_TOKEN || undefined,
          defaultChatModel:
            env.CLOUDFLARE_WORKERS_AI_MODEL || CLOUDFLARE_DEFAULT_CHAT_MODEL,
          timeoutMs
        },
        adapterOptions
      )
    );
}

function asHttpStatus(status: number): ContentfulStatusCode {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 501 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return status;
  }
  if (status === 499) {
    return 499 as ContentfulStatusCode;
  }
  return 502;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<GatewayHonoEnv>();

  const getRegistry = (env: GatewayBindings): ProviderRegistry =>
    options.registry ?? createDefaultProviderRegistry(env, options.fetchImpl);

  const getTeamRepository = (env: GatewayBindings): TeamRepository | null => {
    if (options.teamRepository) {
      return options.teamRepository;
    }
    const connectionString = resolveDatabaseConnectionString(env);
    if (!connectionString) {
      return null;
    }
    return createPostgresTeamRepository(connectionString);
  };

  app.use("*", requestIdMiddleware);

  app.get("/", (c) => {
    const env = c.env ?? {};
    const version = env.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION;
    const registry = getRegistry(env);

    return c.json({
      service: "tomato-ai-gateway",
      version,
      status: "phase_02b_multi_tenant_auth_gateway",
      databaseConfigured: Boolean(
        options.teamRepository || resolveDatabaseConnectionString(env)
      ),
      providersRegistered: registry.list().map((adapter) => ({
        id: adapter.id,
        capabilities: adapter.capabilities,
        chatImplemented: true,
        embeddingsImplemented: false,
        configured:
          adapter.id === "groq"
            ? Boolean(env.GROQ_API_KEY)
            : Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)
      })),
      endpoints: {
        health: "GET /health (public)",
        chatCompletions:
          "POST /v1/chat/completions (Bearer API key required; streaming SSE + tool calling + auto model routing)",
        models: "GET /v1/models (501 not implemented)",
        embeddings: "POST /v1/embeddings (501 not implemented)",
        evalProviders: "GET /api/eval/providers (requires ENABLE_EVAL_ENDPOINTS=true)",
        evalTeam: "POST /api/eval/team (requires ENABLE_EVAL_ENDPOINTS=true)"
      }
    });
  });

  app.get("/health", (c) => {
    const env = c.env ?? {};
    const payload: HealthResponse = HealthResponseSchema.parse({
      status: "ok",
      service: "tomato-ai-gateway",
      version: env.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION,
      environment: resolveGatewayEnvironment(env.ENVIRONMENT),
      timestamp: new Date().toISOString(),
      capabilities: {
        implemented: [...IMPLEMENTED_CAPABILITIES],
        notImplemented: [...NOT_IMPLEMENTED_CAPABILITIES]
      }
    });

    return c.json(payload, 200);
  });

  app.get("/api/eval/providers", (c) => {
    if (!isEvalEndpointsEnabled(c.env?.ENABLE_EVAL_ENDPOINTS)) {
      return c.json(
        createOpenAiError(
          `Route ${c.req.method} ${c.req.path} was not found.`,
          "not_found_error",
          "route_not_found"
        ),
        404
      );
    }

    const payload = EvalProvidersResponseSchema.parse({
      providers: [...SUPPORTED_PROVIDER_IDS]
    });
    return c.json(payload, 200);
  });

  app.post("/api/eval/team", async (c) => {
    const env = c.env ?? {};
    if (!isEvalEndpointsEnabled(env.ENABLE_EVAL_ENDPOINTS)) {
      return c.json(
        createOpenAiError(
          `Route ${c.req.method} ${c.req.path} was not found.`,
          "not_found_error",
          "route_not_found"
        ),
        404
      );
    }

    const rawText = await c.req.text();
    let body: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText);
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
    }

    const parsed = EvalTeamRequestSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const param =
        firstIssue && firstIssue.path.length > 0
          ? firstIssue.path.join(".")
          : null;
      return c.json(
        createOpenAiError(
          firstIssue?.message ?? "Invalid eval team request payload.",
          "invalid_request_error",
          "schema_validation_failed",
          param
        ),
        400
      );
    }

    const repo = getTeamRepository(env);
    if (!repo) {
      return c.json(
        createOpenAiError(
          "Database is not configured in this environment.",
          "api_error",
          "database_not_configured"
        ),
        503
      );
    }

    try {
      const provisioned = await repo.provisionTeam({
        rpmLimit: parsed.data.rpm,
        budgetInr: parsed.data.budget_inr,
        blockedTopics: parsed.data.blocked_topics
      });
      const response = EvalTeamResponseSchema.parse({
        api_key: provisioned.apiKey
      });
      return c.json(response, 201);
    } catch {
      return c.json(
        createOpenAiError(
          "Failed to provision evaluation team.",
          "api_error",
          "team_provisioning_failed"
        ),
        500
      );
    }
  });

  app.get("/v1/models", (c) => {
    return c.json(
      createOpenAiError(
        "Model listing is not implemented yet.",
        "not_implemented_error",
        "models_not_implemented"
      ),
      501
    );
  });

  app.post("/v1/chat/completions", async (c) => {
    const env = c.env ?? {};
    const requestId = c.get("requestId");

    // Authenticate Bearer API key before processing protected payloads.
    const bearer = extractBearerToken(c.req.header("authorization"));
    if (bearer.status === "missing") {
      return c.json(
        createOpenAiError(
          "Missing Authorization Bearer API key.",
          "authentication_error",
          "missing_api_key"
        ),
        401
      );
    }
    if (bearer.status === "malformed") {
      return c.json(
        createOpenAiError(
          "Malformed Authorization header. Expected: Bearer tmt_<secret>.",
          "authentication_error",
          "malformed_api_key"
        ),
        401
      );
    }
    if (!isValidApiKeyFormat(bearer.token)) {
      return c.json(
        createOpenAiError(
          "Invalid API key format.",
          "authentication_error",
          "invalid_api_key"
        ),
        401
      );
    }

    const repo = getTeamRepository(env);
    if (!repo) {
      return c.json(
        createOpenAiError(
          "Database is not configured for API-key authentication.",
          "api_error",
          "database_not_configured"
        ),
        503
      );
    }

    let authResult;
    try {
      const keyHash = await hashApiKey(bearer.token);
      authResult = await repo.authenticateApiKeyHash(keyHash);
    } catch {
      return c.json(
        createOpenAiError(
          "Authentication service failed.",
          "api_error",
          "authentication_backend_error"
        ),
        500
      );
    }

    if (authResult.status === "revoked") {
      return c.json(
        createOpenAiError(
          "API key has been revoked.",
          "authentication_error",
          "revoked_api_key"
        ),
        401
      );
    }
    if (authResult.status !== "authenticated") {
      return c.json(
        createOpenAiError(
          "Invalid API key.",
          "authentication_error",
          "invalid_api_key"
        ),
        401
      );
    }

    // Build trusted TenantContext strictly from database lookup — never client input.
    const tenant: TenantContext = {
      teamId: authResult.teamId,
      apiKeyId: authResult.apiKeyId,
      requestId,
      policy: authResult.policy
    };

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

    const resolved = resolveModelForTeam(
      parsed.data.model,
      authResult.policy,
      {
        groqDefaultModel: env.GROQ_MODEL || GROQ_DEFAULT_MODEL,
        cloudflareDefaultModel:
          env.CLOUDFLARE_WORKERS_AI_MODEL || CLOUDFLARE_DEFAULT_CHAT_MODEL
      }
    );

    if (!resolved) {
      return c.json(
        createOpenAiError(
          `Invalid model identifier "${parsed.data.model}".`,
          "invalid_request_error",
          "unsupported_model",
          "model"
        ),
        400
      );
    }

    const registry = getRegistry(env);
    const adapter = registry.get(resolved.provider);
    if (!adapter || !isLlmProviderAdapter(adapter)) {
      return c.json(
        createOpenAiError(
          `Provider "${resolved.provider}" is not registered for chat completions.`,
          "provider_error",
          "provider_not_available"
        ),
        503
      );
    }

    const requestContext = {
      tenant,
      signal: c.req.raw.signal,
      timeoutMs: resolveTimeoutMs(env.PROVIDER_TIMEOUT_MS)
    };

    const upstreamRequest = {
      ...parsed.data,
      model: resolved.model
    };

    try {
      if (parsed.data.stream) {
        const result = await adapter.chatCompletionStream(
          upstreamRequest,
          requestContext
        );
        return new Response(result.stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            [REQUEST_ID_HEADER]: requestId,
            "x-tomato-provider": resolved.provider,
            "x-tomato-routing-mode": resolved.resolvedBy
          }
        });
      }

      const result = await adapter.chatCompletion(
        upstreamRequest,
        requestContext
      );
      c.header("x-tomato-provider", resolved.provider);
      c.header("x-tomato-routing-mode", resolved.resolvedBy);
      return c.json(result.data, 200);
    } catch (err) {
      if (err instanceof ProviderAdapterError) {
        if (err.retryAfterSeconds !== undefined) {
          c.header("retry-after", String(err.retryAfterSeconds));
        }
        c.header("x-tomato-provider", err.provider);
        c.header("x-tomato-routing-mode", resolved.resolvedBy);
        return c.json(
          createOpenAiError(err.message, err.errorType, err.code),
          asHttpStatus(err.statusCode)
        );
      }
      return c.json(
        createOpenAiError(
          "An unexpected internal error occurred.",
          "api_error",
          "internal_error"
        ),
        500
      );
    }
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
