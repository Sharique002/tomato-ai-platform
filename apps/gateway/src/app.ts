import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ChatCompletionRequestSchema,
  ChatPromptReferenceSchema,
  EmbeddingRequestSchema,
  EvalProvidersResponseSchema,
  EvalTeamRequestSchema,
  EvalTeamResponseSchema,
  HealthResponseSchema,
  SemanticCacheStatsSchema,
  SUPPORTED_PROVIDER_IDS,
  createOpenAiError,
  type HealthResponse,
  type ProviderId,
  type TenantContext
} from "@tomato-ai/contracts";
import {
  createPostgresEvalRepository,
  createPostgresObservabilityRepository,
  createPostgresPromptRepository,
  createPostgresSemanticCacheRepository,
  createPostgresTeamRepository,
  extractBearerToken,
  hashApiKey,
  isValidApiKeyFormat,
  type EvalRepository,
  type ObservabilityRepository,
  type PromptRepository,
  type SemanticCacheRepository,
  type TeamRepository,
  type UsageSettlementInput
} from "@tomato-ai/db";
import {
  CHAOS_HEADER_NAME,
  CLOUDFLARE_BGE_SMALL_DIMENSIONS,
  CLOUDFLARE_DEFAULT_CHAT_MODEL,
  CLOUDFLARE_DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RETRY_POLICY,
  GROQ_DEFAULT_MODEL,
  ProviderAdapterError,
  ProviderCircuitBreaker,
  ProviderLatencyTracker,
  ProviderRegistry,
  calculateEstimatedCostInr,
  createCloudflareWorkersAiAdapter,
  createGroqAdapter,
  estimateRequestTokens,
  executeChatWithResilience,
  executeStreamWithResilience,
  isEmbeddingProviderAdapter,
  parseChaosHeader,
  parseCostProfilesJson,
  parseUsdToInrRate,
  type ProviderCostProfile,
  type RetryPolicyConfig,
  type RoutingEngineConfig,
  type SleepFn,
  type SseStreamFinalReport
} from "@tomato-ai/providers";
import {
  isEvalEndpointsEnabled,
  resolveBoundedInt,
  resolveDatabaseConnectionString,
  resolveGatewayEnvironment,
  resolveTimeoutMs,
  type GatewayBindings,
  type GatewayHonoEnv
} from "./env";
import { REQUEST_ID_HEADER, requestIdMiddleware } from "./middleware/request-id";
import {
  buildCacheKeys,
  evaluateCacheEligibility,
  isCacheableCompletionResponse,
  parseSemanticCacheConfig
} from "./cache";
import { hasBlockedTopic } from "./guardrails/blocked-topics";
import {
  addInr6,
  buildSchemaRepairRequest,
  compileResponseJsonSchema,
  estimateRepairRequestTokens,
  validateStructuredOutput,
  type CompiledResponseJsonSchema
} from "./guardrails/json-schema";
import { redactRequestPii, UnsafeGuardrailPayloadError } from "./guardrails/pii";
import type { EvalMockRunner } from "./evals/mock-runner";
import { registerM6Routes } from "./m6-routes";
import { registerObservabilityRoutes } from "./observability/routes";
import {
  TraceAccumulator,
  scheduleTracePersist,
  type ExecutionContextLike,
  type TraceFinalizeInput,
  type TraceScheduler
} from "./observability/tracer";
import { PromptRenderError, renderPromptMessages } from "./prompts/renderer";
import { buildCandidatePlan } from "./routing";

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
  "intelligent-routing-policies",
  "automatic-provider-fallback",
  "bounded-retries-and-backoff",
  "provider-circuit-breaker",
  "chaos-failure-injection",
  "per-key-rpm-rate-limiting",
  "team-token-budget-reservations",
  "inr-budget-accounting",
  "semantic-cache-pgvector",
  "pii-redaction-and-guardrails",
  "prompt-registry-and-evaluations",
  "tracing-dashboard-and-spend"
] as const;

export const NOT_IMPLEMENTED_CAPABILITIES = [
  "embeddings-endpoint",
  "models-endpoint"
] as const;

const MAX_EVAL_TEAM_BODY_BYTES = 16 * 1024;
const MAX_CHAT_COMPLETION_BODY_BYTES = 1024 * 1024;
const EVAL_TEAM_WINDOW_MS = 60_000;
const DEFAULT_EVAL_TEAM_RPM_LIMIT = 30;
const MAX_EVAL_RATE_BUCKETS = 1024;

function exceedsByteLimit(text: string, limitBytes: number): boolean {
  if (text.length > limitBytes) {
    return true;
  }
  if (text.length * 3 <= limitBytes) {
    return false;
  }
  return new TextEncoder().encode(text).byteLength > limitBytes;
}

function resolveClientRateKey(reqHeader: (name: string) => string | undefined): string {
  const cfIp = reqHeader("cf-connecting-ip")?.trim();
  if (cfIp && cfIp.length > 0 && cfIp.length <= 64) {
    return cfIp;
  }
  const xff = reqHeader("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff && xff.length > 0 && xff.length <= 64) {
    return xff;
  }
  return "global";
}

export interface CreateAppOptions {
  registry?: ProviderRegistry;
  fetchImpl?: typeof fetch;
  teamRepository?: TeamRepository;
  semanticCacheRepository?: SemanticCacheRepository;
  promptRepository?: PromptRepository;
  evalRepository?: EvalRepository;
  observabilityRepository?: ObservabilityRepository;
  traceScheduler?: TraceScheduler;
  evalMockRunner?: EvalMockRunner;
  circuitBreaker?: ProviderCircuitBreaker;
  latencyTracker?: ProviderLatencyTracker;
  routingConfig?: RoutingEngineConfig;
  retryPolicy?: Partial<RetryPolicyConfig>;
  sleep?: SleepFn;
  random?: () => number;
  usdToInrRate?: number;
  enforceInrBudget?: boolean;
  clock?: () => number;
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

function findCostProfile(
  profiles: readonly ProviderCostProfile[],
  provider: ProviderId,
  model: string
): ProviderCostProfile | undefined {
  return profiles.find((p) => p.provider === provider && p.model === model);
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<GatewayHonoEnv>();
  const clock = options.clock ?? Date.now;
  const evalTeamRateBuckets = new Map<string, { windowStartMs: number; count: number }>();

  const checkEvalTeamRateLimit = (
    key: string,
    limit: number,
    nowMs: number
  ): { allowed: true; remaining: number; resetEpochSec: number } | { allowed: false; retryAfterSec: number; resetEpochSec: number } => {
    const windowStartMs = Math.floor(nowMs / EVAL_TEAM_WINDOW_MS) * EVAL_TEAM_WINDOW_MS;
    const resetEpochSec = Math.ceil((windowStartMs + EVAL_TEAM_WINDOW_MS) / 1000);
    if (evalTeamRateBuckets.size >= MAX_EVAL_RATE_BUCKETS) {
      for (const [k, v] of evalTeamRateBuckets) {
        if (v.windowStartMs < windowStartMs) {
          evalTeamRateBuckets.delete(k);
        }
      }
      if (evalTeamRateBuckets.size >= MAX_EVAL_RATE_BUCKETS && !evalTeamRateBuckets.has(key)) {
        const oldestKey = evalTeamRateBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          evalTeamRateBuckets.delete(oldestKey);
        }
      }
    }
    const current = evalTeamRateBuckets.get(key);
    if (!current || current.windowStartMs !== windowStartMs) {
      evalTeamRateBuckets.set(key, { windowStartMs, count: 1 });
      return { allowed: true, remaining: Math.max(0, limit - 1), resetEpochSec };
    }
    if (current.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((windowStartMs + EVAL_TEAM_WINDOW_MS - nowMs) / 1000));
      return { allowed: false, retryAfterSec, resetEpochSec };
    }
    current.count += 1;
    return { allowed: true, remaining: Math.max(0, limit - current.count), resetEpochSec };
  };

  let defaultCircuitBreaker = options.circuitBreaker;
  const defaultLatencyTracker = options.latencyTracker ?? new ProviderLatencyTracker();

  const getCircuitBreaker = (env: GatewayBindings): ProviderCircuitBreaker => {
    if (!defaultCircuitBreaker) {
      defaultCircuitBreaker = new ProviderCircuitBreaker({
        failureThreshold: resolveBoundedInt(env.CIRCUIT_BREAKER_THRESHOLD, 3, 1, 20),
        cooldownMs: resolveBoundedInt(env.CIRCUIT_BREAKER_COOLDOWN_MS, 30_000, 100, 300_000),
        clock
      });
    }
    return defaultCircuitBreaker;
  };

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

  const getSemanticCacheRepository = (
    env: GatewayBindings
  ): SemanticCacheRepository | null => {
    if (options.semanticCacheRepository) {
      return options.semanticCacheRepository;
    }
    const connectionString = resolveDatabaseConnectionString(env);
    if (!connectionString) {
      return null;
    }
    return createPostgresSemanticCacheRepository(connectionString);
  };

  const getPromptRepository = (env: GatewayBindings): PromptRepository | null => {
    if (options.promptRepository) {
      return options.promptRepository;
    }
    const connectionString = resolveDatabaseConnectionString(env);
    if (!connectionString) {
      return null;
    }
    return createPostgresPromptRepository(connectionString);
  };

  const getEvalRepository = (env: GatewayBindings): EvalRepository | null => {
    if (options.evalRepository) {
      return options.evalRepository;
    }
    const connectionString = resolveDatabaseConnectionString(env);
    if (!connectionString) {
      return null;
    }
    return createPostgresEvalRepository(connectionString);
  };

  const getObservabilityRepository = (
    env: GatewayBindings
  ): ObservabilityRepository | null => {
    if (options.observabilityRepository) {
      return options.observabilityRepository;
    }
    const connectionString = resolveDatabaseConnectionString(env);
    if (!connectionString) {
      return null;
    }
    return createPostgresObservabilityRepository(connectionString);
  };

  type AuthenticatedResult = Exclude<
    Awaited<ReturnType<TeamRepository["authenticateApiKeyHash"]>>,
    { status: "invalid" } | { status: "revoked" }
  >;

  const authenticateRequest = async (
    authHeader: string | undefined,
    env: GatewayBindings
  ): Promise<
    | { ok: true; repo: TeamRepository; auth: AuthenticatedResult }
    | { ok: false; status: ContentfulStatusCode; body: ReturnType<typeof createOpenAiError> }
  > => {
    const bearer = extractBearerToken(authHeader);
    if (bearer.status === "missing") {
      return {
        ok: false,
        status: 401,
        body: createOpenAiError(
          "Missing Authorization Bearer API key.",
          "authentication_error",
          "missing_api_key"
        )
      };
    }
    if (bearer.status === "malformed") {
      return {
        ok: false,
        status: 401,
        body: createOpenAiError(
          "Malformed Authorization header. Expected: Bearer tmt_<secret>.",
          "authentication_error",
          "malformed_api_key"
        )
      };
    }
    if (!isValidApiKeyFormat(bearer.token)) {
      return {
        ok: false,
        status: 401,
        body: createOpenAiError(
          "Invalid API key format.",
          "authentication_error",
          "invalid_api_key"
        )
      };
    }

    const repo = getTeamRepository(env);
    if (!repo) {
      return {
        ok: false,
        status: 503,
        body: createOpenAiError(
          "Database is not configured for API-key authentication.",
          "api_error",
          "database_not_configured"
        )
      };
    }

    let authResult;
    try {
      const keyHash = await hashApiKey(bearer.token);
      authResult = await repo.authenticateApiKeyHash(keyHash);
    } catch {
      return {
        ok: false,
        status: 500,
        body: createOpenAiError(
          "Authentication service failed.",
          "api_error",
          "authentication_backend_error"
        )
      };
    }

    if (authResult.status === "revoked") {
      return {
        ok: false,
        status: 401,
        body: createOpenAiError(
          "API key has been revoked.",
          "authentication_error",
          "revoked_api_key"
        )
      };
    }
    if (authResult.status !== "authenticated") {
      return {
        ok: false,
        status: 401,
        body: createOpenAiError(
          "Invalid API key.",
          "authentication_error",
          "invalid_api_key"
        )
      };
    }

    return { ok: true, repo, auth: authResult };
  };

  app.use("*", requestIdMiddleware);
  app.use("*", async (c, next) => {
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    await next();
  });

  app.get("/", (c) => {
    const env = c.env ?? {};
    const version = env.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION;
    const registry = getRegistry(env);

    return c.json({
      service: "tomato-ai-gateway",
      version,
      status: "phase_09_release_ready",
      refundAgent: "standalone workspace @tomato-ai/refund-agent (consumes POST /v1/chat/completions over HTTP)",
      databaseConfigured: Boolean(
        options.teamRepository || resolveDatabaseConnectionString(env)
      ),
      providersRegistered: registry.list().map((adapter) => ({
        id: adapter.id,
        capabilities: adapter.capabilities,
        chatImplemented: true,
        embeddingsImplemented: adapter.capabilities.embeddings,
        configured:
          adapter.id === "groq"
            ? Boolean(env.GROQ_API_KEY)
            : Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN),
        circuitState: getCircuitBreaker(env).getSnapshot(adapter.id).state
      })),
      endpoints: {
        health: "GET /health (public)",
        chatCompletions:
          "POST /v1/chat/completions (auth, M5 guardrails, M2 routing/resilience, M3 RPM/token/INR enforcement, M4 semantic cache)",
        cacheStats: "GET /api/cache/stats (auth, team-scoped)",
        prompts: "POST/GET /api/prompts, /:name, /:name/versions, /:name/active, /:name/promote (auth)",
        evals: "POST/GET /api/eval/datasets, /:id/cases, /api/eval/runs, /:id (auth; mock default)",
        observability: "GET /api/observability/{overview,timeseries,providers,models,budget}, /api/traces, /api/traces/:trace_id (auth)",
        adminObservability: "GET /api/admin/observability/{overview,teams,providers,models}, /api/admin/traces (TOMATO_ADMIN_API_KEY)",
        dashboard: "GET /dashboard (authenticated browser UI)",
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
      timestamp: new Date(clock()).toISOString(),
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

    const evalRpmLimit = resolveBoundedInt(
      env.EVAL_TEAM_RPM_LIMIT,
      DEFAULT_EVAL_TEAM_RPM_LIMIT,
      1,
      600
    );
    const rateKey = resolveClientRateKey((name) => c.req.header(name));
    const rateCheck = checkEvalTeamRateLimit(rateKey, evalRpmLimit, clock());
    c.header("x-ratelimit-limit", String(evalRpmLimit));
    c.header("x-ratelimit-reset", String(rateCheck.resetEpochSec));
    if (!rateCheck.allowed) {
      c.header("x-ratelimit-remaining", "0");
      c.header("retry-after", String(rateCheck.retryAfterSec));
      return c.json(
        createOpenAiError(
          "Too many evaluation team provisioning requests. Retry shortly.",
          "rate_limit_error",
          "eval_team_rate_limited"
        ),
        429
      );
    }
    c.header("x-ratelimit-remaining", String(rateCheck.remaining));

    const declaredEvalLen = c.req.header("content-length");
    if (declaredEvalLen !== undefined) {
      const parsedLen = Number(declaredEvalLen);
      if (Number.isFinite(parsedLen) && parsedLen > MAX_EVAL_TEAM_BODY_BYTES) {
        return c.json(
          createOpenAiError(
            "Eval team request body exceeds 16 KiB limit.",
            "invalid_request_error",
            "payload_too_large"
          ),
          413 as ContentfulStatusCode
        );
      }
    }

    const rawText = await c.req.text();
    if (exceedsByteLimit(rawText, MAX_EVAL_TEAM_BODY_BYTES)) {
      return c.json(
        createOpenAiError(
          "Eval team request body exceeds 16 KiB limit.",
          "invalid_request_error",
          "payload_too_large"
        ),
        413 as ContentfulStatusCode
      );
    }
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
        keyRpmLimit: parsed.data.rpm,
        tokenBudget: parsed.data.token_budget,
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

  app.get("/api/cache/stats", async (c) => {
    const env = c.env ?? {};
    const authOutcome = await authenticateRequest(c.req.header("authorization"), env);
    if (!authOutcome.ok) {
      return c.json(authOutcome.body, authOutcome.status);
    }

    const cacheRepo = getSemanticCacheRepository(env);
    if (!cacheRepo) {
      return c.json(
        createOpenAiError(
          "Database is not configured for semantic cache statistics.",
          "api_error",
          "database_not_configured"
        ),
        503
      );
    }

    try {
      const stats = await cacheRepo.getStats(authOutcome.auth.teamId);
      return c.json(SemanticCacheStatsSchema.parse(stats), 200);
    } catch {
      return c.json(
        createOpenAiError(
          "Semantic cache statistics backend failed.",
          "api_error",
          "cache_stats_backend_error"
        ),
        500
      );
    }
  });

  registerObservabilityRoutes({
    app,
    authenticateRequest: async (authHeader, env) => {
      const outcome = await authenticateRequest(authHeader, env);
      if (!outcome.ok) return outcome;
      return { ok: true, auth: { teamId: outcome.auth.teamId, apiKeyId: outcome.auth.apiKeyId } };
    },
    getObservabilityRepository,
    clock
  });

  registerM6Routes({
    app,
    authenticateRequest: async (authHeader, env) => {
      const outcome = await authenticateRequest(authHeader, env);
      if (!outcome.ok) return outcome;
      return { ok: true, auth: outcome.auth };
    },
    getPromptRepository,
    getEvalRepository,
    evalMockRunner: options.evalMockRunner,
    executeLiveEval: async ({ env, authHeader, requestId, body }) => {
      const started = performance.now();
      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(authHeader ? { authorization: authHeader } : {}),
            [REQUEST_ID_HEADER]: requestId
          },
          body: JSON.stringify(body)
        },
        env
      );
      const latencyMs = Math.max(0, Math.round((performance.now() - started) * 1000) / 1000);
      const providerHeader = res.headers.get("x-tomato-provider");
      const provider =
        providerHeader === "groq" || providerHeader === "cloudflare-workers-ai"
          ? providerHeader
          : null;

      let json: Record<string, unknown> = {};
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        // leave empty
      }

      if (!res.ok) {
        const errObj = (json.error ?? {}) as { code?: unknown; message?: unknown };
        return {
          ok: false,
          status: res.status,
          outputText: null,
          provider,
          latencyMs,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          usageAvailable: false,
          estimatedCostInr: null,
          costSource: "unavailable",
          errorCode: typeof errObj.code === "string" ? errObj.code : `http_${res.status}`,
          errorMessage: typeof errObj.message === "string" ? errObj.message : "Live evaluation request failed."
        };
      }

      const choices = Array.isArray(json.choices) ? (json.choices as Array<{ message?: { content?: unknown } }>) : [];
      const content = choices[0]?.message?.content;
      const usage =
        typeof json.usage === "object" && json.usage !== null
          ? (json.usage as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown })
          : null;
      const hasUsage =
        usage !== null &&
        typeof usage.prompt_tokens === "number" &&
        typeof usage.completion_tokens === "number" &&
        typeof usage.total_tokens === "number";

      let estimatedCostInr: string | null = null;
      let costSource: "estimated" | "unavailable" = "unavailable";
      if (hasUsage && provider) {
        const actualModel = typeof json.model === "string" ? json.model : body.model;
        let profiles: readonly ProviderCostProfile[] = options.routingConfig?.costProfiles ?? [];
        if (options.routingConfig?.costProfiles === undefined) {
          const parsedProfiles = parseCostProfilesJson(env.PROVIDER_COST_PROFILES_JSON);
          if (!("error" in parsedProfiles)) profiles = parsedProfiles.profiles;
        }
        let fxRate = options.usdToInrRate;
        if (fxRate === undefined) {
          const parsedRate = parseUsdToInrRate(env.USD_TO_INR_RATE);
          if (!("error" in parsedRate)) fxRate = parsedRate.rate;
        }
        const profile = findCostProfile(profiles, provider, actualModel);
        if (profile && fxRate !== undefined) {
          estimatedCostInr = calculateEstimatedCostInr({
            inputTokens: usage.prompt_tokens as number,
            outputTokens: usage.completion_tokens as number,
            profile,
            usdToInrRate: fxRate
          }).costInr;
          costSource = "estimated";
        }
      }

      return {
        ok: true,
        status: res.status,
        outputText: typeof content === "string" ? content : "",
        provider,
        latencyMs,
        inputTokens: hasUsage ? (usage.prompt_tokens as number) : null,
        outputTokens: hasUsage ? (usage.completion_tokens as number) : null,
        totalTokens: hasUsage ? (usage.total_tokens as number) : null,
        usageAvailable: hasUsage,
        estimatedCostInr,
        costSource,
        errorCode: null,
        errorMessage: null
      };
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
    const nowMs = clock();

    const authOutcome = await authenticateRequest(c.req.header("authorization"), env);
    if (!authOutcome.ok) {
      return c.json(authOutcome.body, authOutcome.status);
    }
    const repo = authOutcome.repo;
    const authResult = authOutcome.auth;
    const obsRepo = getObservabilityRepository(env);
    const trace = new TraceAccumulator({
      teamId: authResult.teamId,
      apiKeyId: authResult.apiKeyId,
      requestId,
      method: c.req.method,
      route: c.req.path,
      environment: resolveGatewayEnvironment(env.ENVIRONMENT),
      serviceVersion: env.SERVICE_VERSION ?? DEFAULT_SERVICE_VERSION,
      startedAtMs: nowMs
    });
    trace.record({ type: "request_received" });
    trace.record({ type: "authentication_success" });
    const getExecCtx = (): ExecutionContextLike | null => {
      try {
        return c.executionCtx;
      } catch {
        return null;
      }
    };
    const flushTrace = (finalizeInput: TraceFinalizeInput): void => {
      scheduleTracePersist({
        getExecutionCtx: getExecCtx,
        scheduler: options.traceScheduler,
        repo: obsRepo,
        payload: trace.finalize({
          ...finalizeInput,
          completedAtMs: finalizeInput.completedAtMs ?? clock()
        })
      });
    };

    const chaosDirective = parseChaosHeader(c.req.header(CHAOS_HEADER_NAME));
    if ("invalidReason" in chaosDirective) {
      flushTrace({ statusCode: 400, outcome: "error", errorCode: "invalid_chaos_header" });
      return c.json(
        createOpenAiError(
          chaosDirective.invalidReason,
          "invalid_request_error",
          "invalid_chaos_header"
        ),
        400
      );
    }

    const tenant: TenantContext = {
      teamId: authResult.teamId,
      apiKeyId: authResult.apiKeyId,
      requestId,
      policy: authResult.policy
    };

    const declaredChatLen = c.req.header("content-length");
    if (declaredChatLen !== undefined) {
      const parsedLen = Number(declaredChatLen);
      if (Number.isFinite(parsedLen) && parsedLen > MAX_CHAT_COMPLETION_BODY_BYTES) {
        trace.record({ type: "request_validation_failed", metadata: { error_code: "payload_too_large" } });
        flushTrace({ statusCode: 413, outcome: "error", errorCode: "payload_too_large" });
        return c.json(
          createOpenAiError(
            "Request body exceeds 1 MiB limit.",
            "invalid_request_error",
            "payload_too_large"
          ),
          413 as ContentfulStatusCode
        );
      }
    }

    const rawBody = await c.req.text();
    if (exceedsByteLimit(rawBody, MAX_CHAT_COMPLETION_BODY_BYTES)) {
      trace.record({ type: "request_validation_failed", metadata: { error_code: "payload_too_large" } });
      flushTrace({ statusCode: 413, outcome: "error", errorCode: "payload_too_large" });
      return c.json(
        createOpenAiError(
          "Request body exceeds 1 MiB limit.",
          "invalid_request_error",
          "payload_too_large"
        ),
        413 as ContentfulStatusCode
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      trace.record({ type: "request_validation_failed", metadata: { error_code: "invalid_json" } });
      flushTrace({ statusCode: 400, outcome: "error", errorCode: "invalid_json" });
      return c.json(
        createOpenAiError(
          "Request body must be valid JSON.",
          "invalid_request_error",
          "invalid_json"
        ),
        400
      );
    }

    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const rawModel = (body as Record<string, unknown>).model;
      if (typeof rawModel === "string") {
        trace.requestedModel = rawModel;
      }
    }

    let requestCandidate: unknown = body;
    let resolvedPromptMeta: { name: string; version: number } | null = null;
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const obj = body as Record<string, unknown>;
      const hasPrompt = Object.prototype.hasOwnProperty.call(obj, "prompt") && obj.prompt !== undefined;
      const hasMessages = Object.prototype.hasOwnProperty.call(obj, "messages") && obj.messages !== undefined;
      if (hasPrompt && hasMessages) {
        trace.record({ type: "request_validation_failed", metadata: { error_code: "ambiguous_prompt_input" } });
        flushTrace({ statusCode: 400, outcome: "error", errorCode: "ambiguous_prompt_input" });
        return c.json(
          createOpenAiError(
            "Provide either messages or prompt, not both.",
            "invalid_request_error",
            "ambiguous_prompt_input"
          ),
          400
        );
      }
      if (hasPrompt) {
        const promptRefParsed = ChatPromptReferenceSchema.safeParse(obj.prompt);
        if (!promptRefParsed.success) {
          trace.record({ type: "request_validation_failed", metadata: { error_code: "schema_validation_failed" } });
          flushTrace({ statusCode: 400, outcome: "error", errorCode: "schema_validation_failed" });
          return c.json(
            createOpenAiError(
              promptRefParsed.error.issues[0]?.message ?? "Invalid prompt reference.",
              "invalid_request_error",
              "schema_validation_failed",
              "prompt"
            ),
            400
          );
        }
        const promptRepo = getPromptRepository(env);
        if (!promptRepo) {
          flushTrace({ statusCode: 503, outcome: "error", errorCode: "database_not_configured" });
          return c.json(
            createOpenAiError(
              "Database is not configured for prompt resolution.",
              "api_error",
              "database_not_configured"
            ),
            503
          );
        }
        let resolvedPrompt;
        try {
          resolvedPrompt =
            promptRefParsed.data.version !== undefined
              ? await promptRepo.getPromptVersion(
                  authResult.teamId,
                  promptRefParsed.data.name,
                  promptRefParsed.data.version
                )
              : await promptRepo.getActivePromptVersion(
                  authResult.teamId,
                  promptRefParsed.data.name
                );
        } catch {
          flushTrace({ statusCode: 500, outcome: "error", errorCode: "prompt_registry_backend_error" });
          return c.json(
            createOpenAiError(
              "Prompt registry backend error.",
              "api_error",
              "prompt_registry_backend_error"
            ),
            500
          );
        }
        if (!resolvedPrompt) {
          const code =
            promptRefParsed.data.version !== undefined
              ? "prompt_version_not_found"
              : "prompt_not_found";
          flushTrace({ statusCode: 404, outcome: "error", errorCode: code });
          return c.json(
            createOpenAiError(
              "Requested prompt or version was not found.",
              "not_found_error",
              code
            ),
            404
          );
        }
        let rendered;
        try {
          rendered = renderPromptMessages({
            systemTemplate: resolvedPrompt.version.system_template,
            userTemplate: resolvedPrompt.version.user_template,
            variableSchema: resolvedPrompt.version.variable_schema,
            variables: promptRefParsed.data.variables
          });
        } catch (err) {
          if (err instanceof PromptRenderError) {
            flushTrace({ statusCode: 400, outcome: "error", errorCode: err.code });
            return c.json(
              createOpenAiError(err.message, "invalid_request_error", err.code, "prompt.variables"),
              400
            );
          }
          throw err;
        }
        const { prompt: _omitted, ...rest } = obj;
        requestCandidate = { ...rest, messages: rendered.messages };
        resolvedPromptMeta = {
          name: resolvedPrompt.prompt.name,
          version: resolvedPrompt.version.version
        };
        trace.promptName = resolvedPromptMeta.name;
        trace.promptVersion = resolvedPromptMeta.version;
        trace.record({
          type: "prompt_resolved",
          metadata: {
            name: resolvedPromptMeta.name,
            version: resolvedPromptMeta.version
          }
        });
      }
    }

    if (resolvedPromptMeta) {
      c.header("x-tomato-prompt-name", resolvedPromptMeta.name);
      c.header("x-tomato-prompt-version", String(resolvedPromptMeta.version));
    }

    const parsed = ChatCompletionRequestSchema.safeParse(requestCandidate);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const param =
        firstIssue && firstIssue.path.length > 0
          ? firstIssue.path.join(".")
          : null;
      trace.record({ type: "request_validation_failed", metadata: { error_code: "schema_validation_failed" } });
      flushTrace({ statusCode: 400, outcome: "error", errorCode: "schema_validation_failed" });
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

    trace.requestedModel = parsed.data.model;
    trace.isStream = parsed.data.stream;

    if (parsed.data.stream && parsed.data.response_format?.type === "json_schema") {
      trace.record({ type: "request_validation_failed", metadata: { error_code: "unsupported_streaming_response_format" } });
      flushTrace({ statusCode: 400, outcome: "error", errorCode: "unsupported_streaming_response_format" });
      return c.json(
        createOpenAiError(
          "Streaming is not supported with response_format type json_schema because output must be validated before returning.",
          "invalid_request_error",
          "unsupported_streaming_response_format",
          "response_format"
        ),
        400
      );
    }

    // M5/M5.1: Redact PII across messages and nested text fields before topic checks, schema compilation,
    // embeddings, caching, repair prompts, or provider calls.
    let piiResult;
    try {
      piiResult = redactRequestPii(parsed.data);
    } catch (err) {
      if (err instanceof UnsafeGuardrailPayloadError) {
        trace.record({ type: "guardrail_blocked", metadata: { error_code: err.code } });
        flushTrace({ statusCode: 400, outcome: "blocked", errorCode: err.code });
        return c.json(
          createOpenAiError(err.message, "invalid_request_error", err.code),
          400
        );
      }
      throw err;
    }
    const sanitizedRequest = piiResult.sanitizedRequest;

    // M5/M5.1: Enforce authenticated team's blocked_topics (including nested fields) before schema compile,
    // RPM, cache, M3 reservation, or inference.
    let blocked = false;
    try {
      blocked = hasBlockedTopic(sanitizedRequest, authResult.policy.blockedTopics);
    } catch (err) {
      if (err instanceof UnsafeGuardrailPayloadError) {
        trace.record({ type: "guardrail_blocked", metadata: { error_code: err.code } });
        flushTrace({ statusCode: 400, outcome: "blocked", errorCode: err.code });
        return c.json(
          createOpenAiError(err.message, "invalid_request_error", err.code),
          400
        );
      }
      throw err;
    }
    if (blocked) {
      trace.record({ type: "guardrail_blocked", metadata: { error_code: "blocked_topic" } });
      flushTrace({ statusCode: 403, outcome: "blocked", errorCode: "blocked_topic" });
      return c.json(
        createOpenAiError(
          "Request blocked by team content policy.",
          "permission_error",
          "blocked_topic"
        ),
        403
      );
    }

    let compiledSchema: CompiledResponseJsonSchema | null = null;
    if (sanitizedRequest.response_format?.type === "json_schema") {
      const schemaResult = compileResponseJsonSchema(
        sanitizedRequest.response_format.json_schema.name,
        sanitizedRequest.response_format.json_schema.schema
      );
      if (!schemaResult.ok) {
        trace.record({ type: "request_validation_failed", metadata: { error_code: "invalid_json_schema" } });
        flushTrace({ statusCode: 400, outcome: "error", errorCode: "invalid_json_schema" });
        return c.json(
          createOpenAiError(
            schemaResult.error,
            "invalid_request_error",
            "invalid_json_schema",
            "response_format.json_schema.schema"
          ),
          400
        );
      }
      compiledSchema = schemaResult.compiled;
    }

    let costProfiles: readonly ProviderCostProfile[];
    if (options.routingConfig?.costProfiles !== undefined) {
      costProfiles = options.routingConfig.costProfiles;
    } else {
      const parsedProfiles = parseCostProfilesJson(env.PROVIDER_COST_PROFILES_JSON);
      if ("error" in parsedProfiles) {
        flushTrace({ statusCode: 503, outcome: "error", errorCode: "pricing_config_invalid" });
        return c.json(
          createOpenAiError(parsedProfiles.error, "provider_error", "pricing_config_invalid"),
          503
        );
      }
      costProfiles = parsedProfiles.profiles;
    }

    let usdToInrRate: number | undefined;
    if (options.usdToInrRate !== undefined) {
      usdToInrRate = options.usdToInrRate;
    } else {
      const parsedRate = parseUsdToInrRate(env.USD_TO_INR_RATE);
      if ("error" in parsedRate) {
        flushTrace({ statusCode: 503, outcome: "error", errorCode: "pricing_config_invalid" });
        return c.json(
          createOpenAiError(parsedRate.error, "provider_error", "pricing_config_invalid"),
          503
        );
      }
      usdToInrRate = parsedRate.rate;
    }

    const enforceInrRequested =
      options.enforceInrBudget ?? env.ENFORCE_INR_BUDGET === "true";

    const plan = buildCandidatePlan({
      request: sanitizedRequest,
      teamPolicy: authResult.policy,
      options: {
        groqDefaultModel: env.GROQ_MODEL || GROQ_DEFAULT_MODEL,
        cloudflareDefaultModel:
          env.CLOUDFLARE_WORKERS_AI_MODEL || CLOUDFLARE_DEFAULT_CHAT_MODEL
      },
      latencyTracker: defaultLatencyTracker,
      routingConfig: {
        ...options.routingConfig,
        costProfiles
      }
    });

    if (!plan) {
      flushTrace({ statusCode: 400, outcome: "error", errorCode: "unsupported_model" });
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

    trace.routingMode = plan.mode;
    trace.routingPolicy = plan.routingPolicy ?? null;
    trace.record({
      type: "provider_selected",
      provider: plan.candidates[0]?.provider ?? null,
      model: plan.candidates[0]?.model ?? null,
      metadata: {
        routing_mode: plan.mode,
        ...(plan.routingPolicy ? { routing_policy: plan.routingPolicy } : {})
      }
    });

    const candidateProfiles = plan.candidates.map((cand) => ({
      candidate: cand,
      profile: findCostProfile(costProfiles, cand.provider, cand.model)
    }));
    const allCandidatesPriced =
      candidateProfiles.length > 0 &&
      candidateProfiles.every((item) => item.profile !== undefined);
    const pricingReady = allCandidatesPriced && usdToInrRate !== undefined;

    if (enforceInrRequested && !pricingReady) {
      flushTrace({ statusCode: 503, outcome: "error", errorCode: "pricing_not_configured" });
      return c.json(
        createOpenAiError(
          "Pricing configuration (PROVIDER_COST_PROFILES_JSON and USD_TO_INR_RATE) is required for INR budget enforcement.",
          "provider_error",
          "pricing_not_configured"
        ),
        503
      );
    }

    const parsedCacheConfig = parseSemanticCacheConfig(env);
    if ("error" in parsedCacheConfig) {
      flushTrace({ statusCode: 503, outcome: "error", errorCode: "invalid_cache_config" });
      return c.json(
        createOpenAiError(
          parsedCacheConfig.error,
          "provider_error",
          "invalid_cache_config"
        ),
        503
      );
    }
    const cacheConfig = parsedCacheConfig.config;

    let rpm;
    try {
      rpm = await repo.consumeApiKeyRpm(
        authResult.teamId,
        authResult.apiKeyId,
        authResult.keyRpmLimit,
        nowMs
      );
    } catch {
      flushTrace({ statusCode: 500, outcome: "error", errorCode: "rate_limit_backend_error" });
      return c.json(
        createOpenAiError(
          "Rate limit service failed.",
          "api_error",
          "rate_limit_backend_error"
        ),
        500
      );
    }

    const rateLimitHeaders: Record<string, string> = {
      "x-ratelimit-limit": String(rpm.limit),
      "x-ratelimit-remaining": String(rpm.remaining),
      "x-ratelimit-reset": String(rpm.resetEpochSeconds)
    };
    for (const [k, v] of Object.entries(rateLimitHeaders)) {
      c.header(k, v);
    }

    if (!rpm.allowed) {
      c.header("retry-after", String(rpm.retryAfterSeconds));
      flushTrace({ statusCode: 429, outcome: "rate_limited", errorCode: "rate_limit_exceeded" });
      return c.json(
        createOpenAiError(
          `Rate limit of ${rpm.limit} requests per minute exceeded for this API key.`,
          "rate_limit_error",
          "rate_limit_exceeded"
        ),
        429
      );
    }

    const registry = getRegistry(env);
    const cacheRepo = getSemanticCacheRepository(env);
    let cacheStatus: "HIT" | "MISS" | "BYPASS" = "BYPASS";
    let cacheEmbeddingFailed = false;
    let cacheKeys: { contextFingerprint: string; queryHash: string } | null = null;
    let queryEmbedding: readonly number[] | null = null;

    if (cacheConfig.enabled && cacheRepo) {
      if (
        chaosDirective.active ||
        piiResult.piiDetected ||
        sanitizedRequest.response_format !== undefined
      ) {
        cacheStatus = "BYPASS";
        await cacheRepo.recordStat(authResult.teamId, "bypasses").catch(() => {
          // Best-effort cache stats must not break normal routing.
        });
      } else {
        const eligibility = evaluateCacheEligibility(sanitizedRequest);
        if (!eligibility.eligible) {
          cacheStatus = "BYPASS";
          await cacheRepo.recordStat(authResult.teamId, "bypasses").catch(() => {
            // Best-effort cache stats must not break normal routing.
          });
        } else {
          const cfAdapter = registry.get("cloudflare-workers-ai");
          let embedding: readonly number[] | null = null;
          if (!cfAdapter || !isEmbeddingProviderAdapter(cfAdapter)) {
            cacheEmbeddingFailed = true;
            await cacheRepo
              .recordStat(authResult.teamId, "embedding_errors")
              .catch(() => {});
          } else {
            try {
              const embResult = await cfAdapter.createEmbedding(
                {
                  model: CLOUDFLARE_DEFAULT_EMBEDDING_MODEL,
                  input: eligibility.userPrompt,
                  encoding_format: "float"
                },
                {
                  tenant,
                  signal: c.req.raw.signal,
                  timeoutMs: resolveTimeoutMs(env.PROVIDER_TIMEOUT_MS)
                }
              );
              const candidateVec = embResult.data.data[0]?.embedding;
              if (
                Array.isArray(candidateVec) &&
                candidateVec.length === CLOUDFLARE_BGE_SMALL_DIMENSIONS
              ) {
                embedding = candidateVec;
              } else {
                cacheEmbeddingFailed = true;
                await cacheRepo
                  .recordStat(authResult.teamId, "embedding_errors")
                  .catch(() => {});
              }
            } catch {
              cacheEmbeddingFailed = true;
              await cacheRepo
                .recordStat(authResult.teamId, "embedding_errors")
                .catch(() => {});
            }
          }

          if (embedding) {
            try {
              const computedKeys = await buildCacheKeys({
                request: sanitizedRequest,
                plan,
                systemPrompt: eligibility.systemPrompt,
                userPrompt: eligibility.userPrompt
              });
              const lookupResult = await cacheRepo.lookup({
                teamId: authResult.teamId,
                contextFingerprint: computedKeys.contextFingerprint,
                embedding,
                similarityThreshold: cacheConfig.similarityThreshold,
                nowMs
              });

              if (lookupResult.hit) {
                await cacheRepo.recordStat(authResult.teamId, "hits").catch(() => {});
                c.header("x-tomato-cache", "HIT");
                c.header("x-tomato-provider", lookupResult.provider);
                c.header("x-tomato-model", lookupResult.model);
                c.header("x-tomato-routing-mode", plan.mode);
                c.header("x-tomato-fallback-count", "0");
                c.header("x-tomato-retry-count", "0");
                if (plan.routingPolicy) {
                  c.header("x-tomato-routing-policy", plan.routingPolicy);
                }
                trace.cacheStatus = "HIT";
                trace.provider = lookupResult.provider;
                trace.resolvedModel = lookupResult.model;
                trace.record({
                  type: "cache_lookup",
                  provider: lookupResult.provider,
                  model: lookupResult.model,
                  metadata: { cache_status: "HIT" }
                });
                flushTrace({
                  statusCode: 200,
                  outcome: "success",
                  usageAvailable: false,
                  accountingOutcome: "cache_hit"
                });
                // Fresh completion ID and timestamp; omit usage so historical counts are never fabricated.
                return c.json(
                  {
                    id: `chatcmpl_cache_${crypto.randomUUID()}`,
                    object: "chat.completion" as const,
                    created: Math.floor(nowMs / 1000),
                    model: lookupResult.model,
                    choices: lookupResult.cachedResponse.choices
                  },
                  200
                );
              }

              cacheStatus = "MISS";
              cacheKeys = computedKeys;
              queryEmbedding = embedding;
              await cacheRepo.recordStat(authResult.teamId, "misses").catch(() => {});
            } catch {
              // Fail open: cache backend error must not block normal gateway execution.
              cacheStatus = "BYPASS";
              cacheEmbeddingFailed = true;
              cacheKeys = null;
              queryEmbedding = null;
            }
          }
        }
      }
    }

    trace.cacheStatus = cacheStatus;
    trace.record({
      type: "cache_lookup",
      metadata: {
        cache_status: cacheStatus,
        ...(cacheEmbeddingFailed ? { embedding_failed: true } : {})
      }
    });

    const computeWorstCaseCost = (tokens: { inputTokens: number; outputTokens: number }) => {
      let costInr = "0.000000";
      let pricingSource: string | undefined;
      let pricingEffectiveDate: string | undefined;
      let exchangeRateUsdToInr: string | undefined;
      if (pricingReady && usdToInrRate !== undefined) {
        let maxCostNum = -1;
        for (const item of candidateProfiles) {
          const est = calculateEstimatedCostInr({
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            profile: item.profile!,
            usdToInrRate
          });
          const numeric = Number(est.costInr);
          if (numeric > maxCostNum) {
            maxCostNum = numeric;
            costInr = est.costInr;
            pricingSource = est.pricingSource;
            pricingEffectiveDate = est.pricingEffectiveDate;
            exchangeRateUsdToInr = est.exchangeRateUsdToInr;
          }
        }
      }
      return { costInr, pricingSource, pricingEffectiveDate, exchangeRateUsdToInr };
    };

    const gen1Tokens = estimateRequestTokens(sanitizedRequest);
    const gen1ReserveTokens = gen1Tokens.inputTokens + gen1Tokens.outputTokens;
    const gen1WorstCost = computeWorstCaseCost(gen1Tokens);

    const repairTokens = compiledSchema
      ? estimateRepairRequestTokens(sanitizedRequest, compiledSchema.schemaText)
      : null;
    const repairReserveTokens = repairTokens
      ? repairTokens.inputTokens + repairTokens.outputTokens
      : 0;
    const repairWorstCost = repairTokens
      ? computeWorstCaseCost(repairTokens)
      : {
          costInr: "0.000000",
          pricingSource: undefined,
          pricingEffectiveDate: undefined,
          exchangeRateUsdToInr: undefined
        };

    const reserveTokens = gen1ReserveTokens + repairReserveTokens;
    const reserveCostInr =
      pricingReady && compiledSchema
        ? addInr6(gen1WorstCost.costInr, repairWorstCost.costInr)
        : gen1WorstCost.costInr;
    const reservationPricingSource = gen1WorstCost.pricingSource;
    const reservationPricingDate = gen1WorstCost.pricingEffectiveDate;
    const reservationExchangeRate = gen1WorstCost.exchangeRateUsdToInr;

    let reservation;
    try {
      reservation = await repo.reserveTeamBudget({
        teamId: authResult.teamId,
        apiKeyId: authResult.apiKeyId,
        requestId,
        stream: sanitizedRequest.stream,
        reserveTokens,
        reserveCostInr,
        enforceInr: enforceInrRequested,
        pricingSource: reservationPricingSource,
        pricingEffectiveDate: reservationPricingDate,
        exchangeRateUsdToInr: reservationExchangeRate,
        nowMs
      });
    } catch {
      flushTrace({ statusCode: 500, outcome: "error", errorCode: "budget_backend_error" });
      return c.json(
        createOpenAiError(
          "Budget reservation service failed.",
          "api_error",
          "budget_backend_error"
        ),
        500
      );
    }

    if (!reservation.allowed) {
      const msg =
        reservation.reason === "team_token_budget_exceeded"
          ? `Team monthly token budget (${reservation.limit}) exceeded for period ${reservation.periodStart}.`
          : `Team monthly INR spend budget (${reservation.limit}) exceeded for period ${reservation.periodStart}.`;
      flushTrace({ statusCode: 429, outcome: "budget_exceeded", errorCode: reservation.reason });
      return c.json(createOpenAiError(msg, "rate_limit_error", reservation.reason), 429);
    }

    trace.record({
      type: "budget_reserved",
      metadata: { reserve_tokens: reserveTokens, stream: sanitizedRequest.stream }
    });

    const ledgerId = reservation.ledgerId;
    const retryPolicy: Partial<RetryPolicyConfig> = {
      ...DEFAULT_RETRY_POLICY,
      maxAttempts: resolveBoundedInt(
        env.RETRY_MAX_ATTEMPTS,
        options.retryPolicy?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
        1,
        5
      ),
      ...options.retryPolicy
    };

    const computeActualSettlementCost = (
      provider: ProviderId,
      model: string,
      inputTokens: number,
      outputTokens: number
    ) => {
      const profile = findCostProfile(costProfiles, provider, model);
      if (!profile || usdToInrRate === undefined) {
        return undefined;
      }
      return calculateEstimatedCostInr({
        inputTokens,
        outputTokens,
        profile,
        usdToInrRate
      });
    };

    const onStreamComplete = async (report: SseStreamFinalReport): Promise<void> => {
      const actualModel =
        report.model ??
        plan.candidates.find((cand) => cand.provider === report.provider)?.model;

      trace.provider = report.provider;
      if (actualModel) trace.resolvedModel = actualModel;

      let accountingOutcome: string = "failed";
      try {
        if (report.outcome === "completed") {
          if (report.usage && actualModel) {
            accountingOutcome = "completed";
            const cost = computeActualSettlementCost(
              report.provider,
              actualModel,
              report.usage.prompt_tokens,
              report.usage.completion_tokens
            );
            await repo.settleUsage({
              teamId: authResult.teamId,
              ledgerId,
              outcome: "completed",
              provider: report.provider,
              model: actualModel,
              inputTokens: report.usage.prompt_tokens,
              outputTokens: report.usage.completion_tokens,
              totalTokens: report.usage.total_tokens,
              estimatedCostInr: cost?.costInr,
              pricingSource: cost?.pricingSource,
              pricingEffectiveDate: cost?.pricingEffectiveDate,
              exchangeRateUsdToInr: cost?.exchangeRateUsdToInr,
              providerMetering: report.metering
            });
          } else {
            accountingOutcome = "completed_usage_unavailable";
            await repo.settleUsage({
              teamId: authResult.teamId,
              ledgerId,
              outcome: "completed_usage_unavailable",
              provider: report.provider,
              model: actualModel,
              providerMetering: report.metering
            });
          }
        } else {
          accountingOutcome = report.outcome === "cancelled" ? "cancelled" : "failed";
          await repo.settleUsage({
            teamId: authResult.teamId,
            ledgerId,
            outcome: report.outcome === "cancelled" ? "cancelled" : "failed",
            provider: report.provider,
            model: actualModel,
            providerMetering: report.metering,
            errorCode: report.errorCode
          });
        }
      } catch (err) {
        accountingOutcome = "settlement_error";
        throw err;
      } finally {
        trace.record({
          type:
            report.outcome === "completed"
              ? "stream_completed"
              : report.outcome === "cancelled"
                ? "stream_cancelled"
                : "provider_failed",
          provider: report.provider,
          model: actualModel ?? null,
          metadata: {
            outcome: report.outcome,
            ...(report.errorCode ? { error_code: report.errorCode } : {})
          }
        });
        trace.record({
          type: "usage_settled",
          provider: report.provider,
          model: actualModel ?? null,
          metadata: { accounting_outcome: accountingOutcome }
        });
        const hasUsage = report.outcome === "completed" && Boolean(report.usage);
        flushTrace({
          statusCode: report.outcome === "completed" ? 200 : report.outcome === "cancelled" ? 499 : 502,
          outcome:
            report.outcome === "completed"
              ? "success"
              : report.outcome === "cancelled"
                ? "cancelled"
                : "error",
          errorCode: report.errorCode ?? null,
          accountingOutcome,
          usageAvailable: hasUsage,
          inputTokens: hasUsage ? report.usage!.prompt_tokens : null,
          outputTokens: hasUsage ? report.usage!.completion_tokens : null,
          totalTokens: hasUsage ? report.usage!.total_tokens : null,
          providerMetering: report.metering ?? null
        });
      }
    };

    const requestContext = {
      tenant,
      signal: c.req.raw.signal,
      timeoutMs: resolveTimeoutMs(env.PROVIDER_TIMEOUT_MS),
      onStreamComplete: sanitizedRequest.stream ? onStreamComplete : undefined
    };

    const commonExecOptions = {
      candidates: plan.candidates,
      registry,
      request: sanitizedRequest,
      context: requestContext,
      onTraceEvent: trace.providerTraceHandler,
      chaosFailProvider: chaosDirective.active
        ? chaosDirective.failProvider
        : undefined,
      circuitBreaker: getCircuitBreaker(env),
      latencyTracker: defaultLatencyTracker,
      retryPolicy,
      sleep: options.sleep,
      random: options.random
    };

    try {
      if (sanitizedRequest.stream) {
        trace.record({ type: "stream_started" });
        const { result, diagnostics } =
          await executeStreamWithResilience(commonExecOptions);

        trace.provider = diagnostics.provider;
        trace.resolvedModel = diagnostics.model;
        trace.timeToFirstDataMs = Math.max(
          0,
          Math.round((clock() - nowMs) * 1000) / 1000
        );
        trace.record({
          type: "stream_first_data",
          provider: diagnostics.provider,
          model: diagnostics.model,
          durationMs: trace.timeToFirstDataMs
        });

        const headers: Record<string, string> = {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
          [REQUEST_ID_HEADER]: requestId,
          ...rateLimitHeaders,
          "x-tomato-cache": cacheStatus,
          ...(resolvedPromptMeta ? { "x-tomato-prompt-name": resolvedPromptMeta.name, "x-tomato-prompt-version": String(resolvedPromptMeta.version) } : {}),
          "x-tomato-provider": diagnostics.provider,
          "x-tomato-model": diagnostics.model,
          "x-tomato-routing-mode": plan.mode,
          "x-tomato-fallback-count": String(diagnostics.fallbackCount),
          "x-tomato-retry-count": String(diagnostics.retryCount)
        };
        if (plan.routingPolicy) {
          headers["x-tomato-routing-policy"] = plan.routingPolicy;
        }

        return new Response(result.stream, { status: 200, headers });
      }

      const { result, diagnostics } =
        await executeChatWithResilience(commonExecOptions);

      const buildCompletedSettlement = (
        targetLedgerId: string,
        genData: typeof result.data,
        genDiag: typeof diagnostics,
        genMeta: typeof result.meta,
        unavailableEstimateTokens?: number,
        unavailableEstimateCostInr?: string
      ): UsageSettlementInput => {
        const modelUsed = genData.model || genDiag.model;
        if (genData.usage) {
          const cost = computeActualSettlementCost(
            genDiag.provider,
            modelUsed,
            genData.usage.prompt_tokens,
            genData.usage.completion_tokens
          );
          return {
            teamId: authResult.teamId,
            ledgerId: targetLedgerId,
            outcome: "completed",
            provider: genDiag.provider,
            model: modelUsed,
            inputTokens: genData.usage.prompt_tokens,
            outputTokens: genData.usage.completion_tokens,
            totalTokens: genData.usage.total_tokens,
            estimatedCostInr: cost?.costInr,
            pricingSource: cost?.pricingSource,
            pricingEffectiveDate: cost?.pricingEffectiveDate,
            exchangeRateUsdToInr: cost?.exchangeRateUsdToInr,
            providerMetering: genMeta.metering
          };
        }
        return {
          teamId: authResult.teamId,
          ledgerId: targetLedgerId,
          outcome: "completed_usage_unavailable",
          provider: genDiag.provider,
          model: modelUsed,
          providerMetering: genMeta.metering,
          unavailableEstimateTokens,
          unavailableEstimateCostInr
        };
      };

      const actualModel = result.data.model || diagnostics.model;

      if (compiledSchema) {
        const gen1Settlement = buildCompletedSettlement(
          ledgerId,
          result.data,
          diagnostics,
          result.meta,
          gen1ReserveTokens,
          gen1WorstCost.costInr
        );
        const gen1Validation = validateStructuredOutput(
          compiledSchema,
          result.data,
          result.meta.reasoningOnly
        );

        if (gen1Validation.valid) {
          trace.provider = diagnostics.provider;
          trace.resolvedModel = actualModel;
          trace.record({ type: "schema_validated", provider: diagnostics.provider, model: actualModel, metadata: { valid: true, attempt: 1 } });
          let gen1Acct = result.data.usage ? "completed" : "completed_usage_unavailable";
          try {
            await repo.settleUsage(gen1Settlement);
          } catch {
            gen1Acct = "settlement_error";
            // Preserve valid completed response even if settlement encounters a transient error.
          }
          trace.record({ type: "usage_settled", provider: diagnostics.provider, model: actualModel, metadata: { accounting_outcome: gen1Acct } });
          flushTrace({
            statusCode: 200,
            outcome: "success",
            accountingOutcome: gen1Acct,
            usageAvailable: Boolean(result.data.usage),
            inputTokens: result.data.usage?.prompt_tokens ?? null,
            outputTokens: result.data.usage?.completion_tokens ?? null,
            totalTokens: result.data.usage?.total_tokens ?? null,
            providerMetering: result.meta.metering ?? null
          });
          c.header("x-tomato-cache", "BYPASS");
          c.header("x-tomato-schema-validated", "true");
          c.header("x-tomato-repair-attempts", "0");
          c.header("x-tomato-provider", diagnostics.provider);
          c.header("x-tomato-model", diagnostics.model);
          c.header("x-tomato-routing-mode", plan.mode);
          c.header("x-tomato-fallback-count", String(diagnostics.fallbackCount));
          c.header("x-tomato-retry-count", String(diagnostics.retryCount));
          if (plan.routingPolicy) {
            c.header("x-tomato-routing-policy", plan.routingPolicy);
          }
          return c.json(result.data, 200);
        }

        // First generation failed JSON Schema validation -> atomically settle gen1 and reserve exactly 1 repair.
        const repairRequestId =
          requestId.length > 121 ? `${requestId.slice(0, 121)}:repair` : `${requestId}:repair`;
        let repairReservation;
        try {
          repairReservation = await repo.settleAndReserveRepair({
            teamId: authResult.teamId,
            apiKeyId: authResult.apiKeyId,
            gen1Settlement,
            repairRequestId,
            repairReserveTokens,
            repairReserveCostInr: repairWorstCost.costInr,
            enforceInr: enforceInrRequested,
            repairPricingSource: repairWorstCost.pricingSource,
            repairPricingEffectiveDate: repairWorstCost.pricingEffectiveDate,
            repairExchangeRateUsdToInr: repairWorstCost.exchangeRateUsdToInr
          });
        } catch {
          await repo.settleUsage(gen1Settlement).catch(() => {});
          flushTrace({ statusCode: 500, outcome: "error", errorCode: "budget_backend_error", accountingOutcome: "settlement_error" });
          return c.json(
            createOpenAiError(
              "Budget reservation service failed during schema repair.",
              "api_error",
              "budget_backend_error"
            ),
            500
          );
        }

        if (!repairReservation.allowed) {
          c.header("x-tomato-cache", "BYPASS");
          c.header("x-tomato-schema-validated", "false");
          c.header("x-tomato-repair-attempts", "0");
          if (repairReservation.reason === "ledger_not_reserved") {
            flushTrace({ statusCode: 500, outcome: "error", errorCode: "budget_backend_error" });
            return c.json(
              createOpenAiError(
                "Unable to initiate schema repair reservation.",
                "api_error",
                "budget_backend_error"
              ),
              500
            );
          }
          const msg =
            repairReservation.reason === "team_token_budget_exceeded"
              ? `Team monthly token budget (${repairReservation.limit}) exceeded for period ${repairReservation.periodStart} before schema repair.`
              : `Team monthly INR spend budget (${repairReservation.limit}) exceeded for period ${repairReservation.periodStart} before schema repair.`;
          flushTrace({ statusCode: 429, outcome: "budget_exceeded", errorCode: repairReservation.reason });
          return c.json(createOpenAiError(msg, "rate_limit_error", repairReservation.reason), 429);
        }

        trace.record({ type: "schema_validated", provider: diagnostics.provider, model: actualModel, metadata: { valid: false, attempt: 1 } });
        trace.record({ type: "schema_repair_attempt", metadata: { attempt: 2 } });
        const repairLedgerId = repairReservation.repairLedgerId;
        const repairRequest = buildSchemaRepairRequest(
          sanitizedRequest,
          compiledSchema,
          result.data,
          gen1Validation.errors
        );

        let repairOut;
        try {
          repairOut = await executeChatWithResilience({
            ...commonExecOptions,
            request: repairRequest,
            context: {
              ...requestContext,
              onStreamComplete: undefined
            }
          });
        } catch (repairErr) {
          const repairOutcome =
            repairErr instanceof ProviderAdapterError && repairErr.code === "client_cancelled"
              ? "cancelled"
              : "failed";
          await repo
            .settleUsage({
              teamId: authResult.teamId,
              ledgerId: repairLedgerId,
              outcome: repairOutcome,
              provider: repairErr instanceof ProviderAdapterError ? repairErr.provider : undefined,
              errorCode: repairErr instanceof ProviderAdapterError ? repairErr.code : "internal_error"
            })
            .catch(() => {});

          c.header("x-tomato-cache", "BYPASS");
          c.header("x-tomato-schema-validated", "false");
          c.header("x-tomato-repair-attempts", "1");
          if (repairErr instanceof ProviderAdapterError) {
            trace.provider = repairErr.provider;
            flushTrace({
              statusCode: asHttpStatus(repairErr.statusCode),
              outcome: repairOutcome === "cancelled" ? "cancelled" : "error",
              errorCode: repairErr.code,
              accountingOutcome: repairOutcome
            });
            if (repairErr.retryAfterSeconds !== undefined) {
              c.header("retry-after", String(repairErr.retryAfterSeconds));
            }
            c.header("x-tomato-provider", repairErr.provider);
            c.header("x-tomato-routing-mode", plan.mode);
            if (plan.routingPolicy) {
              c.header("x-tomato-routing-policy", plan.routingPolicy);
            }
            return c.json(
              createOpenAiError(repairErr.message, repairErr.errorType, repairErr.code),
              asHttpStatus(repairErr.statusCode)
            );
          }
          flushTrace({
            statusCode: 500,
            outcome: "error",
            errorCode: "internal_error",
            accountingOutcome: repairOutcome
          });
          return c.json(
            createOpenAiError(
              "An unexpected internal error occurred during schema repair.",
              "api_error",
              "internal_error"
            ),
            500
          );
        }

        const gen2Settlement = buildCompletedSettlement(
          repairLedgerId,
          repairOut.result.data,
          repairOut.diagnostics,
          repairOut.result.meta
        );
        try {
          await repo.settleUsage(gen2Settlement);
        } catch {
          // Preserve primary validation response.
        }

        c.header("x-tomato-cache", "BYPASS");
        c.header("x-tomato-repair-attempts", "1");
        c.header("x-tomato-provider", repairOut.diagnostics.provider);
        c.header("x-tomato-model", repairOut.diagnostics.model);
        c.header("x-tomato-routing-mode", plan.mode);
        c.header(
          "x-tomato-fallback-count",
          String(diagnostics.fallbackCount + repairOut.diagnostics.fallbackCount)
        );
        c.header(
          "x-tomato-retry-count",
          String(diagnostics.retryCount + repairOut.diagnostics.retryCount)
        );
        if (plan.routingPolicy) {
          c.header("x-tomato-routing-policy", plan.routingPolicy);
        }

        const gen2Validation = validateStructuredOutput(
          compiledSchema,
          repairOut.result.data,
          repairOut.result.meta.reasoningOnly
        );
        trace.provider = repairOut.diagnostics.provider;
        trace.resolvedModel = repairOut.result.data.model || repairOut.diagnostics.model;
        if (!gen2Validation.valid) {
          c.header("x-tomato-schema-validated", "false");
          trace.record({ type: "schema_validated", provider: trace.provider, model: trace.resolvedModel, metadata: { valid: false, attempt: 2 } });
          flushTrace({
            statusCode: 502,
            outcome: "error",
            errorCode: "response_schema_validation_failed",
            accountingOutcome: "completed_after_repair_invalid",
            usageAvailable: Boolean(result.data.usage && repairOut.result.data.usage),
            inputTokens: result.data.usage && repairOut.result.data.usage ? result.data.usage.prompt_tokens + repairOut.result.data.usage.prompt_tokens : null,
            outputTokens: result.data.usage && repairOut.result.data.usage ? result.data.usage.completion_tokens + repairOut.result.data.usage.completion_tokens : null,
            totalTokens: result.data.usage && repairOut.result.data.usage ? result.data.usage.total_tokens + repairOut.result.data.usage.total_tokens : null,
            providerMetering: repairOut.result.meta.metering ?? null
          });
          return c.json(
            createOpenAiError(
              "Assistant output failed JSON Schema validation after one repair attempt.",
              "provider_error",
              "response_schema_validation_failed"
            ),
            502
          );
        }

        c.header("x-tomato-schema-validated", "true");
        // Combine usage only when both generations reported actual counts; per-generation rows live in usage_ledger.
        const combinedUsage =
          result.data.usage && repairOut.result.data.usage
            ? {
                prompt_tokens:
                  result.data.usage.prompt_tokens + repairOut.result.data.usage.prompt_tokens,
                completion_tokens:
                  result.data.usage.completion_tokens +
                  repairOut.result.data.usage.completion_tokens,
                total_tokens:
                  result.data.usage.total_tokens + repairOut.result.data.usage.total_tokens
              }
            : undefined;
        trace.record({ type: "schema_validated", provider: trace.provider, model: trace.resolvedModel, metadata: { valid: true, attempt: 2 } });
        trace.record({ type: "usage_settled", provider: trace.provider, model: trace.resolvedModel, metadata: { accounting_outcome: combinedUsage ? "completed" : "completed_usage_unavailable" } });
        flushTrace({
          statusCode: 200,
          outcome: "success",
          accountingOutcome: combinedUsage ? "completed" : "completed_usage_unavailable",
          usageAvailable: Boolean(combinedUsage),
          inputTokens: combinedUsage?.prompt_tokens ?? null,
          outputTokens: combinedUsage?.completion_tokens ?? null,
          totalTokens: combinedUsage?.total_tokens ?? null,
          providerMetering: repairOut.result.meta.metering ?? null
        });
        const responsePayload = combinedUsage
          ? { ...repairOut.result.data, usage: combinedUsage }
          : (() => {
              const { usage: _omitted, ...rest } = repairOut.result.data;
              return rest;
            })();
        return c.json(responsePayload, 200);
      }

      let mainAcct = result.data.usage ? "completed" : "completed_usage_unavailable";
      try {
        await repo.settleUsage(
          buildCompletedSettlement(ledgerId, result.data, diagnostics, result.meta)
        );
      } catch {
        mainAcct = "settlement_error";
        // Never convert a completed upstream response into a 500 on settlement error.
      }
      trace.provider = diagnostics.provider;
      trace.resolvedModel = actualModel;
      trace.record({
        type: "usage_settled",
        provider: diagnostics.provider,
        model: actualModel,
        metadata: { accounting_outcome: mainAcct }
      });
      flushTrace({
        statusCode: 200,
        outcome: "success",
        accountingOutcome: mainAcct,
        usageAvailable: Boolean(result.data.usage),
        inputTokens: result.data.usage?.prompt_tokens ?? null,
        outputTokens: result.data.usage?.completion_tokens ?? null,
        totalTokens: result.data.usage?.total_tokens ?? null,
        providerMetering: result.meta.metering ?? null
      });

      if (
        cacheStatus === "MISS" &&
        cacheRepo &&
        cacheKeys &&
        queryEmbedding &&
        !piiResult.piiDetected &&
        sanitizedRequest.response_format === undefined &&
        isCacheableCompletionResponse(result.data, result.meta.reasoningOnly)
      ) {
        try {
          await cacheRepo.store({
            teamId: authResult.teamId,
            contextFingerprint: cacheKeys.contextFingerprint,
            queryHash: cacheKeys.queryHash,
            embedding: queryEmbedding,
            cachedResponse: {
              object: "chat.completion",
              model: actualModel,
              choices: result.data.choices
            },
            provider: diagnostics.provider,
            model: actualModel,
            ttlSeconds: cacheConfig.ttlSeconds,
            nowMs
          });
          await cacheRepo.recordStat(authResult.teamId, "writes").catch(() => {});
        } catch {
          // Never convert a completed upstream response into an error on cache write failure.
        }
      }

      c.header("x-tomato-cache", cacheStatus);
      c.header("x-tomato-provider", diagnostics.provider);
      c.header("x-tomato-model", diagnostics.model);
      c.header("x-tomato-routing-mode", plan.mode);
      c.header("x-tomato-fallback-count", String(diagnostics.fallbackCount));
      c.header("x-tomato-retry-count", String(diagnostics.retryCount));
      if (plan.routingPolicy) {
        c.header("x-tomato-routing-policy", plan.routingPolicy);
      }

      return c.json(result.data, 200);
    } catch (err) {
      const settleOutcome =
        err instanceof ProviderAdapterError && err.code === "client_cancelled"
          ? "cancelled"
          : "failed";
      await repo
        .settleUsage({
          teamId: authResult.teamId,
          ledgerId,
          outcome: settleOutcome,
          provider: err instanceof ProviderAdapterError ? err.provider : undefined,
          errorCode: err instanceof ProviderAdapterError ? err.code : "internal_error"
        })
        .catch(() => {
          // Preserve primary error response.
        });

      if (err instanceof ProviderAdapterError) {
        trace.provider = err.provider;
        flushTrace({
          statusCode: asHttpStatus(err.statusCode),
          outcome: settleOutcome === "cancelled" ? "cancelled" : "error",
          errorCode: err.code,
          accountingOutcome: settleOutcome
        });
        if (err.retryAfterSeconds !== undefined) {
          c.header("retry-after", String(err.retryAfterSeconds));
        }
        c.header("x-tomato-cache", cacheStatus);
        c.header("x-tomato-provider", err.provider);
        c.header("x-tomato-routing-mode", plan.mode);
        if (plan.routingPolicy) {
          c.header("x-tomato-routing-policy", plan.routingPolicy);
        }
        return c.json(
          createOpenAiError(err.message, err.errorType, err.code),
          asHttpStatus(err.statusCode)
        );
      }
      flushTrace({
        statusCode: 500,
        outcome: "error",
        errorCode: "internal_error",
        accountingOutcome: settleOutcome
      });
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
