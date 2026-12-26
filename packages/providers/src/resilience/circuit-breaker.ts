import type { ProviderId } from "@tomato-ai/contracts";
import type { ProviderAdapterError } from "../errors";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxProbes: number;
  clock?: () => number;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: Readonly<{
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxProbes: number;
}> = Object.freeze({
  failureThreshold: 3,
  cooldownMs: 30_000,
  halfOpenMaxProbes: 1
});

export interface CircuitBreakerDecision {
  readonly allowed: boolean;
  readonly state: CircuitState;
  readonly isProbe: boolean;
}

export interface ProviderCircuitSnapshot {
  readonly provider: ProviderId;
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly openedAtMs: number | null;
  readonly halfOpenInFlight: number;
  readonly lastFailureAtMs: number | null;
  readonly lastSuccessAtMs: number | null;
}

interface InternalBreakerState {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  halfOpenInFlight: number;
  lastFailureAtMs: number | null;
  lastSuccessAtMs: number | null;
}

export function isEligibleCircuitFailure(error: ProviderAdapterError): boolean {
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
    error.statusCode === 429 ||
    error.statusCode === 502 ||
    error.statusCode === 503 ||
    error.statusCode === 504 ||
    error.code === "provider_timeout" ||
    error.code === "provider_network_error" ||
    error.code === "provider_upstream_error"
  );
}

/**
 * Isolate-local in-memory provider circuit breaker (CLOSED -> OPEN -> HALF_OPEN).
 * NOTE: In Cloudflare Workers this state is local to a single Worker isolate and
 * is NOT globally coordinated across edge PoPs.
 */
export class ProviderCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly clock: () => number;
  private readonly states = new Map<ProviderId, InternalBreakerState>();

  constructor(config: Partial<CircuitBreakerConfig> = {}) {
    this.failureThreshold =
      config.failureThreshold ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.failureThreshold;
    this.cooldownMs =
      config.cooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.cooldownMs;
    this.halfOpenMaxProbes =
      config.halfOpenMaxProbes ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.halfOpenMaxProbes;
    this.clock = config.clock ?? Date.now;
  }

  private getOrCreate(provider: ProviderId): InternalBreakerState {
    let entry = this.states.get(provider);
    if (!entry) {
      entry = {
        state: "CLOSED",
        consecutiveFailures: 0,
        openedAtMs: null,
        halfOpenInFlight: 0,
        lastFailureAtMs: null,
        lastSuccessAtMs: null
      };
      this.states.set(provider, entry);
    }
    return entry;
  }

  canExecute(provider: ProviderId): CircuitBreakerDecision {
    const entry = this.getOrCreate(provider);
    const now = this.clock();

    if (entry.state === "CLOSED") {
      return { allowed: true, state: "CLOSED", isProbe: false };
    }

    if (entry.state === "OPEN") {
      if (entry.openedAtMs !== null && now - entry.openedAtMs >= this.cooldownMs) {
        entry.state = "HALF_OPEN";
        entry.halfOpenInFlight = 1;
        return { allowed: true, state: "HALF_OPEN", isProbe: true };
      }
      return { allowed: false, state: "OPEN", isProbe: false };
    }

    // HALF_OPEN
    if (entry.halfOpenInFlight < this.halfOpenMaxProbes) {
      entry.halfOpenInFlight += 1;
      return { allowed: true, state: "HALF_OPEN", isProbe: true };
    }
    return { allowed: false, state: "HALF_OPEN", isProbe: false };
  }

  recordSuccess(provider: ProviderId): void {
    const entry = this.getOrCreate(provider);
    entry.state = "CLOSED";
    entry.consecutiveFailures = 0;
    entry.openedAtMs = null;
    entry.halfOpenInFlight = 0;
    entry.lastSuccessAtMs = this.clock();
  }

  recordFailure(provider: ProviderId, error: ProviderAdapterError): void {
    if (!isEligibleCircuitFailure(error)) {
      this.releaseProbeWithoutResult(provider);
      return;
    }

    const entry = this.getOrCreate(provider);
    const now = this.clock();
    entry.lastFailureAtMs = now;
    entry.consecutiveFailures += 1;

    if (entry.state === "HALF_OPEN") {
      entry.state = "OPEN";
      entry.openedAtMs = now;
      entry.halfOpenInFlight = 0;
      return;
    }

    if (entry.state === "CLOSED" && entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = "OPEN";
      entry.openedAtMs = now;
      entry.halfOpenInFlight = 0;
    }
  }

  releaseProbeWithoutResult(provider: ProviderId): void {
    const entry = this.states.get(provider);
    if (!entry || entry.state !== "HALF_OPEN") {
      return;
    }
    if (entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
  }

  getSnapshot(provider: ProviderId): ProviderCircuitSnapshot {
    const entry = this.getOrCreate(provider);
    return {
      provider,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      openedAtMs: entry.openedAtMs,
      halfOpenInFlight: entry.halfOpenInFlight,
      lastFailureAtMs: entry.lastFailureAtMs,
      lastSuccessAtMs: entry.lastSuccessAtMs
    };
  }

  getAllSnapshots(): ProviderCircuitSnapshot[] {
    return [...this.states.keys()].map((id) => this.getSnapshot(id));
  }
}
