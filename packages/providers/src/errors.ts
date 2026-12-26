import type { ProviderId } from "@tomato-ai/contracts";

export class ProviderAdapterError extends Error {
  public readonly provider: ProviderId;
  public readonly code: string;
  public readonly statusCode: number;
  public readonly retryable: boolean;

  constructor(
    provider: ProviderId,
    message: string,
    code: string,
    statusCode = 502,
    retryable = false,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "ProviderAdapterError";
    this.provider = provider;
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

export class NotImplementedProviderError extends ProviderAdapterError {
  constructor(provider: ProviderId, operation: string) {
    super(
      provider,
      `Provider adapter "${provider}" has not implemented "${operation}" yet.`,
      "provider_not_implemented",
      501,
      false
    );
    this.name = "NotImplementedProviderError";
  }
}
