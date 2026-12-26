import type { ChatCompletionRequest, ChatCompletionResponse, ProviderId } from "@tomato-ai/contracts";
import { ProviderAdapterError } from "../errors";
import type { ProviderRegistry } from "../registry";
import {
  isLlmProviderAdapter,
  type AbortSignalLike,
  type ProviderAdapterResult,
  type ProviderRequestContext,
  type ProviderStreamResult
} from "../types";
import { createChaosInjectedError } from "./chaos";
import type { ProviderCircuitBreaker } from "./circuit-breaker";
import type { ProviderLatencyTracker } from "./latency-tracker";
import type { ProviderModelCandidate } from "./routing-profiles";

export interface RetryPolicyConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicyConfig> = Object.freeze({
  maxAttempts: 2,
  baseDelayMs: 150,
  maxDelayMs: 2_000,
  jitterRatio: 0.2,
  maxRetryAfterMs: 5_000
});

export type SleepFn = (ms: number, signal?: AbortSignalLike) => Promise<void>;

export const defaultSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request cancelled during retry backoff."));
      return;
    }

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Request cancelled during retry backoff."));
    };

    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

export function isRetryableProviderError(error: ProviderAdapterError): boolean {
  if (
    error.code === "chaos_injected_failure" ||
    error.code === "client_cancelled" ||
    error.code === "provider_not_configured" ||
    error.code === "provider_auth_error" ||
    error.code === "provider_invalid_request" ||
    error.code === "provider_model_not_found" ||
    error.code === "provider_not_implemented"
  ) {
    return false;
  }
  return (
    error.retryable ||
    error.statusCode === 429 ||
    error.statusCode === 502 ||
    error.statusCode === 503 ||
    error.statusCode === 504
  );
}

export function canFallbackAfterError(error: ProviderAdapterError): boolean {
  if (
    error.code === "client_cancelled" ||
    error.code === "provider_invalid_request"
  ) {
    return false;
  }
  return true;
}

export function computeBackoffDelayMs(
  attempt: number,
  error: ProviderAdapterError,
  policy: RetryPolicyConfig,
  random: () => number = Math.random
): number {
  if (error.retryAfterSeconds !== undefined) {
    return Math.min(
      Math.max(0, error.retryAfterSeconds * 1000),
      policy.maxRetryAfterMs
    );
  }
  const exp = Math.min(
    policy.baseDelayMs * 2 ** Math.max(0, attempt - 1),
    policy.maxDelayMs
  );
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * policy.jitterRatio * exp);
  return Math.min(exp + jitter, policy.maxDelayMs);
}

export interface ExecutionAttemptSummary {
  readonly provider: ProviderId;
  readonly model: string;
  readonly outcome:
    | "success"
    | "error"
    | "skipped_circuit_open"
    | "chaos_injected";
  readonly code?: string;
  readonly statusCode?: number;
}

export interface ResilientExecutionDiagnostics {
  readonly provider: ProviderId;
  readonly model: string;
  readonly retryCount: number;
  readonly fallbackCount: number;
  readonly attempts: ExecutionAttemptSummary[];
}

export interface ProviderTraceEvent {
  readonly type:
    | "provider_attempt"
    | "provider_retry"
    | "provider_fallback"
    | "provider_circuit_skipped"
    | "provider_chaos_injected"
    | "provider_completed"
    | "provider_failed";
  readonly provider: ProviderId;
  readonly model: string;
  readonly durationMs?: number;
  readonly attempt?: number;
  readonly statusCode?: number;
  readonly errorCode?: string;
}

export interface ExecuteWithResilienceOptions {
  readonly candidates: readonly ProviderModelCandidate[];
  readonly onTraceEvent?: (event: ProviderTraceEvent) => void;
  readonly registry: ProviderRegistry;
  readonly request: ChatCompletionRequest;
  readonly context: ProviderRequestContext;
  readonly mode: "non_stream" | "stream";
  readonly chaosFailProvider?: ProviderId;
  readonly circuitBreaker?: ProviderCircuitBreaker;
  readonly latencyTracker?: ProviderLatencyTracker;
  readonly retryPolicy?: Partial<RetryPolicyConfig>;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
}

export type ResilientResult<T> = {
  readonly result: T;
  readonly diagnostics: ResilientExecutionDiagnostics;
};

export async function executeChatWithResilience(
  options: Omit<ExecuteWithResilienceOptions, "mode">
): Promise<ResilientResult<ProviderAdapterResult<ChatCompletionResponse>>> {
  return runResilientExecution({ ...options, mode: "non_stream" }) as Promise<
    ResilientResult<ProviderAdapterResult<ChatCompletionResponse>>
  >;
}

export async function executeStreamWithResilience(
  options: Omit<ExecuteWithResilienceOptions, "mode">
): Promise<ResilientResult<ProviderStreamResult>> {
  return runResilientExecution({ ...options, mode: "stream" }) as Promise<
    ResilientResult<ProviderStreamResult>
  >;
}

async function runResilientExecution(
  options: ExecuteWithResilienceOptions
): Promise<
  ResilientResult<ProviderAdapterResult<ChatCompletionResponse> | ProviderStreamResult>
> {
  const {
    candidates,
    registry,
    request,
    context,
    mode,
    chaosFailProvider,
    circuitBreaker,
    latencyTracker,
    sleep = defaultSleep,
    random = Math.random,
    onTraceEvent
  } = options;

  const emit = (event: ProviderTraceEvent): void => {
    try {
      onTraceEvent?.(event);
    } catch {
      // Observability hooks must never affect routing or retries.
    }
  };

  const policy: RetryPolicyConfig = {
    ...DEFAULT_RETRY_POLICY,
    ...options.retryPolicy
  };

  if (candidates.length === 0) {
    throw new ProviderAdapterError(
      "groq",
      "No eligible providers are available for this request.",
      "no_eligible_providers",
      503,
      false,
      { errorType: "provider_error" }
    );
  }

  let retryCount = 0;
  let fallbackCount = 0;
  let lastError: ProviderAdapterError | undefined;
  const attempts: ExecutionAttemptSummary[] = [];

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx]!;
    if (idx > 0) {
      fallbackCount += 1;
      emit({ type: "provider_fallback", provider: candidate.provider, model: candidate.model });
    }

    // Exact chaos failure injection: never calls provider, never updates breaker or latency.
    if (chaosFailProvider && chaosFailProvider === candidate.provider) {
      const chaosError = createChaosInjectedError(candidate.provider);
      lastError = chaosError;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        outcome: "chaos_injected",
        code: chaosError.code,
        statusCode: chaosError.statusCode
      });
      emit({
        type: "provider_chaos_injected",
        provider: candidate.provider,
        model: candidate.model,
        statusCode: chaosError.statusCode,
        errorCode: chaosError.code
      });
      continue;
    }

    const adapter = registry.get(candidate.provider);
    if (!adapter || !isLlmProviderAdapter(adapter)) {
      const missingErr = new ProviderAdapterError(
        candidate.provider,
        `Provider "${candidate.provider}" is not registered for chat completions.`,
        "provider_not_available",
        503,
        false
      );
      lastError = missingErr;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        outcome: "error",
        code: missingErr.code,
        statusCode: missingErr.statusCode
      });
      continue;
    }

    const breakerDecision = circuitBreaker?.canExecute(candidate.provider);
    if (breakerDecision && !breakerDecision.allowed) {
      const openErr = new ProviderAdapterError(
        candidate.provider,
        `Provider "${candidate.provider}" circuit breaker is open.`,
        "provider_circuit_open",
        503,
        true
      );
      lastError = openErr;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        outcome: "skipped_circuit_open",
        code: openErr.code,
        statusCode: openErr.statusCode
      });
      emit({
        type: "provider_circuit_skipped",
        provider: candidate.provider,
        model: candidate.model,
        statusCode: openErr.statusCode,
        errorCode: openErr.code
      });
      continue;
    }

    let candidateSucceeded = false;
    let candidateSettledBreaker = false;

    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      if (context.signal?.aborted) {
        if (!candidateSettledBreaker && breakerDecision?.isProbe) {
          circuitBreaker?.releaseProbeWithoutResult(candidate.provider);
        }
        throw new ProviderAdapterError(
          candidate.provider,
          "Request was cancelled by the client.",
          "client_cancelled",
          499,
          false
        );
      }

      try {
        const providerRequest: ChatCompletionRequest = {
          ...request,
          model: candidate.model,
          stream: mode === "stream"
        };

        emit({
          type: "provider_attempt",
          provider: candidate.provider,
          model: candidate.model,
          attempt
        });
        const result =
          mode === "stream"
            ? await adapter.chatCompletionStream(providerRequest, context)
            : await adapter.chatCompletion(providerRequest, context);

        circuitBreaker?.recordSuccess(candidate.provider);
        latencyTracker?.record(candidate.provider, result.meta.latencyMs);
        candidateSucceeded = true;
        candidateSettledBreaker = true;
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          outcome: "success"
        });
        emit({
          type: "provider_completed",
          provider: candidate.provider,
          model: candidate.model,
          durationMs: result.meta.latencyMs,
          attempt
        });

        return {
          result,
          diagnostics: {
            provider: candidate.provider,
            model: candidate.model,
            retryCount,
            fallbackCount,
            attempts
          }
        };
      } catch (err) {
        const adapterErr =
          err instanceof ProviderAdapterError
            ? err
            : new ProviderAdapterError(
                candidate.provider,
                "Unexpected upstream provider error.",
                "provider_error",
                502,
                true,
                { cause: err }
              );

        lastError = adapterErr;
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          outcome: "error",
          code: adapterErr.code,
          statusCode: adapterErr.statusCode
        });
        emit({
          type: "provider_failed",
          provider: candidate.provider,
          model: candidate.model,
          attempt,
          statusCode: adapterErr.statusCode,
          errorCode: adapterErr.code
        });

        const shouldRetry =
          isRetryableProviderError(adapterErr) && attempt < policy.maxAttempts;

        if (!shouldRetry) {
          circuitBreaker?.recordFailure(candidate.provider, adapterErr);
          candidateSettledBreaker = true;
          if (!canFallbackAfterError(adapterErr)) {
            throw adapterErr;
          }
          break;
        }

        // Wait bounded backoff before retrying the same candidate.
        retryCount += 1;
        const delayMs = computeBackoffDelayMs(attempt, adapterErr, policy, random);
        emit({
          type: "provider_retry",
          provider: candidate.provider,
          model: candidate.model,
          attempt: attempt + 1,
          statusCode: adapterErr.statusCode,
          errorCode: adapterErr.code,
          durationMs: delayMs
        });
        try {
          await sleep(delayMs, context.signal);
        } catch {
          if (!candidateSettledBreaker && breakerDecision?.isProbe) {
            circuitBreaker?.releaseProbeWithoutResult(candidate.provider);
          }
          throw new ProviderAdapterError(
            candidate.provider,
            "Request was cancelled by the client.",
            "client_cancelled",
            499,
            false
          );
        }
      }
    }

    if (!candidateSucceeded && !candidateSettledBreaker && breakerDecision?.isProbe) {
      circuitBreaker?.releaseProbeWithoutResult(candidate.provider);
    }
  }

  // All candidates were exhausted or skipped.
  if (lastError) {
    if (candidates.length > 1 && lastError.code !== "chaos_injected_failure") {
      throw new ProviderAdapterError(
        lastError.provider,
        `All eligible providers failed (${lastError.message}).`,
        lastError.code === "provider_circuit_open"
          ? "all_providers_unavailable"
          : lastError.code,
        lastError.statusCode,
        lastError.retryable,
        {
          errorType: lastError.errorType,
          retryAfterSeconds: lastError.retryAfterSeconds,
          cause: lastError
        }
      );
    }
    throw lastError;
  }

  throw new ProviderAdapterError(
    "groq",
    "All eligible providers are unavailable.",
    "all_providers_unavailable",
    503,
    true
  );
}
