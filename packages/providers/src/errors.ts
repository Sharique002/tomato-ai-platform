import type { OpenAiErrorType, ProviderId } from "@tomato-ai/contracts";

export class ProviderAdapterError extends Error {
  public readonly provider: ProviderId;
  public readonly code: string;
  public readonly errorType: OpenAiErrorType;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly retryAfterSeconds?: number;

  constructor(
    provider: ProviderId,
    message: string,
    code: string,
    statusCode = 502,
    retryable = false,
    options?: ErrorOptions & {
      errorType?: OpenAiErrorType;
      retryAfterSeconds?: number;
    }
  ) {
    super(message, options);
    this.name = "ProviderAdapterError";
    this.provider = provider;
    this.code = code;
    this.errorType = options?.errorType ?? mapStatusToErrorType(statusCode, code);
    this.statusCode = statusCode;
    this.retryable = retryable;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export class NotImplementedProviderError extends ProviderAdapterError {
  constructor(provider: ProviderId, operation: string) {
    super(
      provider,
      `Provider adapter "${provider}" has not implemented "${operation}" yet.`,
      "provider_not_implemented",
      501,
      false,
      { errorType: "not_implemented_error" }
    );
    this.name = "NotImplementedProviderError";
  }
}

function mapStatusToErrorType(
  statusCode: number,
  code: string
): OpenAiErrorType {
  if (code === "provider_not_implemented") {
    return "not_implemented_error";
  }
  if (statusCode === 400 || statusCode === 422) {
    return "invalid_request_error";
  }
  if (statusCode === 404) {
    return "not_found_error";
  }
  if (statusCode === 429) {
    return "rate_limit_error";
  }
  if (statusCode === 501) {
    return "not_implemented_error";
  }
  return "provider_error";
}

export function redactSensitiveText(
  input: string,
  secrets: readonly (string | undefined)[] = []
): string {
  let out = input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, "[REDACTED_GROQ_KEY]")
    .replace(/(authorization\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]");

  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  return out;
}
