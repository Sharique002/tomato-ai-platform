import {
  MAX_TRACE_EVENTS_PER_TRACE,
  MAX_TRACE_METADATA_BYTES,
  type ProviderId,
  type TraceCacheStatus,
  type TraceEventType,
  type TraceOutcome
} from "@tomato-ai/contracts";
import type {
  ObservabilityRepository,
  PersistTraceInput,
  TraceEventRecordInput
} from "@tomato-ai/db";
import type { ProviderTraceEvent } from "@tomato-ai/providers";
import { redactTextPii } from "../guardrails/pii";

const SENSITIVE_META_KEY_REGEX =
  /key|token|secret|auth|password|prompt|message|content|email|phone|aadhaar|pan|cookie|credential|connection|dsn|header|variable|body|raw/i;
const MAX_META_STRING_LEN = 160;
const encoder = new TextEncoder();

export interface TraceEventInput {
  type: TraceEventType;
  provider?: ProviderId | null;
  model?: string | null;
  durationMs?: number | null;
  metadata?: Record<string, unknown>;
}

export interface TraceFinalizeInput {
  statusCode: number;
  outcome: TraceOutcome;
  errorCode?: string | null;
  completedAtMs?: number;
  accountingOutcome?: string | null;
  usageAvailable?: boolean;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  providerMetering?: Record<string, unknown> | null;
}

export type TraceScheduler = (task: Promise<void>) => void;

function sanitizeErrorCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = redactTextPii(raw).text.trim().slice(0, 128);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeMetering(
  raw: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!raw) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_META_KEY_REGEX.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string") {
      out[key] = redactTextPii(value).text.slice(0, 64);
    }
  }
  if (Object.keys(out).length === 0) return null;
  const json = JSON.stringify(out);
  return encoder.encode(json).byteLength <= MAX_TRACE_METADATA_BYTES ? out : null;
}

export function sanitizeTraceMetadata(
  raw: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!raw) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_META_KEY_REGEX.test(key)) continue;
    if (value === null || value === undefined) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string") {
      const redacted = redactTextPii(value).text;
      out[key] =
        redacted.length > MAX_META_STRING_LEN
          ? redacted.slice(0, MAX_META_STRING_LEN)
          : redacted;
    }
    if (encoder.encode(JSON.stringify(out)).byteLength > MAX_TRACE_METADATA_BYTES) {
      delete out[key];
      break;
    }
  }
  return out;
}

export interface TraceAccumulatorInit {
  teamId: string;
  apiKeyId: string | null;
  requestId: string;
  method: string;
  route: string;
  environment: string;
  serviceVersion: string;
  startedAtMs: number;
  isSynthetic?: boolean;
}

export class TraceAccumulator {
  readonly traceId: string;
  readonly teamId: string;
  readonly apiKeyId: string | null;
  readonly requestId: string;
  readonly method: string;
  readonly route: string;
  readonly environment: string;
  readonly serviceVersion: string;
  readonly startedAtMs: number;
  readonly isSynthetic: boolean;

  requestedModel: string | null = null;
  resolvedModel: string | null = null;
  provider: ProviderId | null = null;
  routingMode: "explicit" | "team_policy" | null = null;
  routingPolicy: string | null = null;
  fallbackCount = 0;
  retryCount = 0;
  cacheStatus: TraceCacheStatus | null = null;
  isStream = false;
  providerDurationMs: number | null = null;
  timeToFirstDataMs: number | null = null;
  promptName: string | null = null;
  promptVersion: number | null = null;
  evalRunId: string | null = null;
  usageAvailable = false;
  inputTokens: number | null = null;
  outputTokens: number | null = null;
  totalTokens: number | null = null;
  providerMetering: Record<string, unknown> | null = null;
  accountingOutcome: string | null = null;

  private readonly events: TraceEventRecordInput[] = [];
  private finalized = false;

  constructor(init: TraceAccumulatorInit) {
    this.traceId = crypto.randomUUID();
    this.teamId = init.teamId;
    this.apiKeyId = init.apiKeyId;
    this.requestId = init.requestId.slice(0, 128);
    this.method = init.method.slice(0, 16);
    this.route = init.route.slice(0, 128);
    this.environment = init.environment.slice(0, 32);
    this.serviceVersion = init.serviceVersion.slice(0, 64);
    this.startedAtMs = init.startedAtMs;
    this.isSynthetic = Boolean(init.isSynthetic);
  }

  record(input: TraceEventInput): void {
    if (this.events.length >= MAX_TRACE_EVENTS_PER_TRACE) {
      return;
    }
    const sequence = this.events.length + 1;
    const duration =
      input.durationMs !== undefined &&
      input.durationMs !== null &&
      Number.isFinite(input.durationMs) &&
      input.durationMs >= 0
        ? Math.round(input.durationMs * 1000) / 1000
        : null;
    this.events.push({
      id: crypto.randomUUID(),
      teamId: this.teamId,
      traceId: this.traceId,
      sequence,
      eventType: input.type,
      provider: input.provider ?? null,
      model: input.model ? input.model.slice(0, 128) : null,
      durationMs: duration,
      metadata: sanitizeTraceMetadata(input.metadata)
    });
  }

  readonly providerTraceHandler = (event: ProviderTraceEvent): void => {
    const meta: Record<string, unknown> = {};
    if (event.attempt !== undefined) meta.attempt = event.attempt;
    if (event.statusCode !== undefined) meta.status_code = event.statusCode;
    if (event.errorCode !== undefined) meta.error_code = event.errorCode;

    if (event.type === "provider_retry") {
      this.retryCount += 1;
    } else if (event.type === "provider_fallback") {
      this.fallbackCount += 1;
    } else if (event.type === "provider_completed" && event.durationMs !== undefined) {
      this.providerDurationMs =
        Math.round(((this.providerDurationMs ?? 0) + Math.max(0, event.durationMs)) * 1000) / 1000;
    }

    this.record({
      type: event.type,
      provider: event.provider,
      model: event.model,
      durationMs: event.durationMs ?? null,
      metadata: meta
    });
  };

  finalize(input: TraceFinalizeInput): PersistTraceInput | null {
    if (this.finalized) return null;
    this.finalized = true;

    const completedAtMs = Math.max(this.startedAtMs, input.completedAtMs ?? Date.now());
    const latencyMs = Math.max(0, Math.round((completedAtMs - this.startedAtMs) * 1000) / 1000);
    if (input.accountingOutcome !== undefined) {
      this.accountingOutcome = input.accountingOutcome;
    }
    if (input.usageAvailable !== undefined) {
      this.usageAvailable = input.usageAvailable;
    }
    if (input.inputTokens !== undefined) this.inputTokens = input.inputTokens;
    if (input.outputTokens !== undefined) this.outputTokens = input.outputTokens;
    if (input.totalTokens !== undefined) this.totalTokens = input.totalTokens;
    if (input.providerMetering !== undefined) {
      this.providerMetering = sanitizeMetering(input.providerMetering);
    }

    const safeErrorCode = sanitizeErrorCode(input.errorCode);
    this.record({
      type: input.outcome === "success" ? "request_completed" : "request_failed",
      provider: this.provider,
      model: this.resolvedModel,
      durationMs: latencyMs,
      metadata: {
        status_code: input.statusCode,
        outcome: input.outcome,
        ...(safeErrorCode ? { error_code: safeErrorCode } : {})
      }
    });

    return {
      trace: {
        id: this.traceId,
        teamId: this.teamId,
        requestId: this.requestId,
        apiKeyId: this.apiKeyId,
        method: this.method,
        route: this.route,
        statusCode: input.statusCode,
        outcome: input.outcome,
        environment: this.environment,
        serviceVersion: this.serviceVersion,
        requestedModel: this.requestedModel ? this.requestedModel.slice(0, 128) : null,
        resolvedModel: this.resolvedModel ? this.resolvedModel.slice(0, 128) : null,
        provider: this.provider,
        routingMode: this.routingMode,
        routingPolicy: this.routingPolicy ? this.routingPolicy.slice(0, 64) : null,
        fallbackCount: this.fallbackCount,
        retryCount: this.retryCount,
        cacheStatus: this.cacheStatus,
        isStream: this.isStream,
        isSynthetic: this.isSynthetic,
        latencyMs,
        providerDurationMs: this.providerDurationMs,
        timeToFirstDataMs: this.timeToFirstDataMs,
        promptName: this.promptName ? this.promptName.slice(0, 128) : null,
        promptVersion: this.promptVersion,
        evalRunId: this.evalRunId,
        usageAvailable: this.usageAvailable,
        inputTokens: this.usageAvailable ? this.inputTokens : null,
        outputTokens: this.usageAvailable ? this.outputTokens : null,
        totalTokens: this.usageAvailable ? this.totalTokens : null,
        providerMetering: this.providerMetering,
        accountingOutcome: this.accountingOutcome ? this.accountingOutcome.slice(0, 64) : null,
        errorCode: safeErrorCode,
        startedAt: new Date(this.startedAtMs).toISOString(),
        completedAt: new Date(completedAtMs).toISOString()
      },
      events: [...this.events]
    };
  }
}

let persistFailureCounter = 0;

export function getTracePersistFailureCount(): number {
  return persistFailureCounter;
}

export function resetTracePersistFailureCountForTests(): void {
  persistFailureCounter = 0;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");

function getVercelWaitUntil(): ((promise: Promise<unknown>) => void) | null {
  const holder = (
    globalThis as Record<
      symbol,
      { get?: () => { waitUntil?: (promise: Promise<unknown>) => void } | undefined } | undefined
    >
  )[VERCEL_REQUEST_CONTEXT_SYMBOL];
  const fn = holder?.get?.()?.waitUntil;
  return typeof fn === "function" ? fn : null;
}

/**
 * Schedules trace persistence asynchronously and fails open:
 * - Never blocks JSON responses.
 * - Never produces unhandled promise rejections.
 * - Uses injected `traceScheduler` (tests), Cloudflare Workers `executionCtx.waitUntil`,
 *   or Vercel Fluid Compute `Symbol.for("@vercel/request-context")` `waitUntil`.
 */
export function scheduleTracePersist(params: {
  getExecutionCtx: () => ExecutionContextLike | null;
  scheduler?: TraceScheduler;
  repo: ObservabilityRepository | null;
  payload: PersistTraceInput | null;
}): void {
  if (!params.repo || !params.payload) return;
  const repo = params.repo;
  const payload = params.payload;
  const task = Promise.resolve()
    .then(() => repo.persistTrace(payload))
    .catch(() => {
      persistFailureCounter += 1;
    });

  if (params.scheduler) {
    params.scheduler(task);
    return;
  }

  const ctx = params.getExecutionCtx();
  if (ctx) {
    try {
      ctx.waitUntil(task);
      return;
    } catch {
      // Fallback below if runtime rejects waitUntil.
    }
  }

  const vercelWaitUntil = getVercelWaitUntil();
  if (vercelWaitUntil) {
    try {
      vercelWaitUntil(task);
      return;
    } catch {
      // Fallback below if Vercel request context rejects waitUntil.
    }
  }
  void task;
}
