import type { ProviderId } from "@tomato-ai/contracts";

export interface ProviderLatencySnapshot {
  readonly provider: ProviderId;
  readonly ewmaMs: number;
  readonly samples: number;
}

/**
 * Isolate-local EWMA latency estimator updated strictly from successful
 * upstream responses (never from failed, cancelled, or chaos-injected calls).
 */
export class ProviderLatencyTracker {
  private readonly alpha: number;
  private readonly stats = new Map<ProviderId, { ewmaMs: number; samples: number }>();

  constructor(alpha = 0.3) {
    if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
      throw new Error("EWMA alpha must be in (0, 1].");
    }
    this.alpha = alpha;
  }

  record(provider: ProviderId, latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) {
      return;
    }
    const existing = this.stats.get(provider);
    if (!existing) {
      this.stats.set(provider, { ewmaMs: latencyMs, samples: 1 });
      return;
    }
    existing.ewmaMs = this.alpha * latencyMs + (1 - this.alpha) * existing.ewmaMs;
    existing.samples += 1;
  }

  getEstimate(provider: ProviderId): number | undefined {
    return this.stats.get(provider)?.ewmaMs;
  }

  getSnapshot(provider: ProviderId): ProviderLatencySnapshot | undefined {
    const entry = this.stats.get(provider);
    if (!entry) {
      return undefined;
    }
    return {
      provider,
      ewmaMs: entry.ewmaMs,
      samples: entry.samples
    };
  }

  getAllSnapshots(): ProviderLatencySnapshot[] {
    return [...this.stats.keys()]
      .map((id) => this.getSnapshot(id))
      .filter((s): s is ProviderLatencySnapshot => s !== undefined);
  }
}
