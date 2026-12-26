import type { ProviderId } from "@tomato-ai/contracts";
import { ProviderAdapterError, redactSensitiveText } from "./errors";
import type { AbortSignalLike } from "./types";

export interface TimeoutAbortHandle {
  readonly signal: AbortSignal;
  didTimeout(): boolean;
  wasExternallyAborted(): boolean;
  abort(reason?: unknown): void;
  cleanup(): void;
}

export function createTimeoutAbortHandle(
  timeoutMs: number,
  externalSignal?: AbortSignalLike
): TimeoutAbortHandle {
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;

  const onExternalAbort = (): void => {
    externallyAborted = true;
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new Error(`Upstream provider request timed out after ${timeoutMs}ms.`)
    );
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    wasExternallyAborted: () => externallyAborted,
    abort: (reason?: unknown) => {
      externallyAborted = true;
      controller.abort(reason);
    },
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  };
}

export function mapAbortOrNetworkError(
  provider: ProviderId,
  err: unknown,
  abortHandle: TimeoutAbortHandle,
  secrets: readonly (string | undefined)[] = []
): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }
  if (abortHandle.didTimeout()) {
    return new ProviderAdapterError(
      provider,
      `Provider "${provider}" request timed out.`,
      "provider_timeout",
      504,
      true,
      { cause: err }
    );
  }
  if (abortHandle.wasExternallyAborted()) {
    return new ProviderAdapterError(
      provider,
      "Request was cancelled by the client.",
      "client_cancelled",
      499,
      false,
      { cause: err }
    );
  }

  const rawMessage =
    err instanceof Error
      ? err.message
      : "Network error contacting upstream provider.";
  return new ProviderAdapterError(
    provider,
    redactSensitiveText(rawMessage, secrets) ||
      "Network error contacting upstream provider.",
    "provider_network_error",
    502,
    true,
    { cause: err }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractUpstreamErrorMessage(bodyText: string): string | undefined {
  if (!bodyText.trim()) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
        return parsed.error.message;
      }
      if (typeof parsed.error === "string") {
        return parsed.error;
      }
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const first = parsed.errors[0];
        if (isRecord(first) && typeof first.message === "string") {
          return first.message;
        }
      }
      if (typeof parsed.message === "string") {
        return parsed.message;
      }
    }
  } catch {
    // Upstream returned plain text or HTML; fall through to bounded snippet.
  }

  return bodyText.slice(0, 300).trim();
}

export function normalizeProviderHttpError(
  provider: ProviderId,
  status: number,
  bodyText: string,
  headers: Headers,
  secrets: readonly (string | undefined)[] = []
): ProviderAdapterError {
  const rawMessage = extractUpstreamErrorMessage(bodyText);
  const safeMessage = rawMessage
    ? redactSensitiveText(rawMessage, secrets)
    : `Provider "${provider}" returned HTTP ${status}.`;

  const retryAfterHeader = headers.get("retry-after");
  const retryAfterParsed = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
  const retryAfterSeconds =
    Number.isFinite(retryAfterParsed) && retryAfterParsed >= 0
      ? retryAfterParsed
      : undefined;

  if (status === 400 || status === 422) {
    return new ProviderAdapterError(
      provider,
      safeMessage,
      "provider_invalid_request",
      400,
      false,
      { errorType: "invalid_request_error" }
    );
  }
  if (status === 401 || status === 403) {
    return new ProviderAdapterError(
      provider,
      `Provider "${provider}" authentication failed (upstream HTTP ${status}).`,
      "provider_auth_error",
      502,
      false,
      { errorType: "provider_error" }
    );
  }
  if (status === 404) {
    return new ProviderAdapterError(
      provider,
      safeMessage,
      "provider_model_not_found",
      404,
      false,
      { errorType: "not_found_error" }
    );
  }
  if (status === 429) {
    return new ProviderAdapterError(
      provider,
      safeMessage,
      "rate_limit_error",
      429,
      true,
      { errorType: "rate_limit_error", retryAfterSeconds }
    );
  }
  if (status >= 500) {
    return new ProviderAdapterError(
      provider,
      safeMessage,
      "provider_upstream_error",
      502,
      true,
      { errorType: "provider_error" }
    );
  }
  return new ProviderAdapterError(
    provider,
    safeMessage,
    "provider_http_error",
    502,
    false,
    { errorType: "provider_error" }
  );
}

export function extractUpstreamRequestId(headers: Headers): string | undefined {
  return headers.get("x-request-id") ?? headers.get("cf-ray") ?? undefined;
}
