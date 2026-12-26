import {
  createOpenAiError,
  type ProviderId,
  type ProviderMeteringMetadata,
  type TokenUsage
} from "@tomato-ai/contracts";
import { ProviderAdapterError, redactSensitiveText } from "./errors";
import { mapAbortOrNetworkError, type TimeoutAbortHandle } from "./http";
import { extractUsageAndMetering } from "./normalize";
import type { SseStreamFinalReport } from "./types";

const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSseEventBlock(rawBlock: string): string | null {
  const dataLines: string[] = [];
  for (const line of rawBlock.split("\n")) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  return dataLines.length === 0 ? null : dataLines.join("\n");
}

function formatSseErrorEvent(message: string, code: string): Uint8Array {
  return encoder.encode(
    `data: ${JSON.stringify(createOpenAiError(message, "provider_error", code))}\n\n`
  );
}

function extractSseEmbeddedError(
  provider: ProviderId,
  payload: unknown,
  secrets: readonly (string | undefined)[]
): ProviderAdapterError | null {
  if (!isRecord(payload) || !payload.error) {
    return null;
  }

  let message = `Provider "${provider}" returned a streaming error.`;
  let code = "provider_stream_error";
  let statusCode = 502;
  let retryable = false;

  if (isRecord(payload.error)) {
    if (typeof payload.error.message === "string" && payload.error.message.trim()) {
      message = redactSensitiveText(payload.error.message, secrets);
    }
    if (typeof payload.error.code === "string" && payload.error.code.trim()) {
      code = payload.error.code;
    }
    if (
      payload.error.type === "rate_limit_error" ||
      payload.error.code === "rate_limit_exceeded"
    ) {
      statusCode = 429;
      retryable = true;
    }
  } else if (typeof payload.error === "string" && payload.error.trim()) {
    message = redactSensitiveText(payload.error, secrets);
  }

  return new ProviderAdapterError(provider, message, code, statusCode, retryable);
}

export interface OpenSseStreamOptions {
  provider: ProviderId;
  response: Response;
  abortHandle: TimeoutAbortHandle;
  secrets?: readonly (string | undefined)[];
  onComplete?: (report: SseStreamFinalReport) => void | Promise<void>;
}

/**
 * Peeks only until the first valid SSE data event (so pre-content provider errors
 * become clean HTTP JSON errors instead of broken 200 OK streams), then forwards
 * all subsequent SSE events incrementally without buffering or altering payloads.
 * Inspects chunk usage/metering metadata and calls `onComplete` exactly once
 * after the stream commits (never on pre-first-event failures).
 */
export async function openOpenAiSseStream(
  options: OpenSseStreamOptions
): Promise<ReadableStream<Uint8Array>> {
  const { provider, response, abortHandle, secrets = [], onComplete } = options;
  if (!response.body) {
    abortHandle.cleanup();
    throw new ProviderAdapterError(
      provider,
      `Provider "${provider}" returned an empty streaming response body.`,
      "empty_provider_stream",
      502,
      true
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let upstreamDone = false;
  let sawDoneMarker = false;
  let closed = false;
  let reportedComplete = false;
  let firstEvent: string | null = null;
  const pendingEvents: string[] = [];

  // Capture header-level metering (e.g., Cloudflare cf-ai-neurons) upfront if present.
  const initialHeaderMetering = extractUsageAndMetering(
    undefined,
    undefined,
    response.headers
  ).metering;
  let capturedUsage: TokenUsage | undefined;
  let capturedMetering: ProviderMeteringMetadata | undefined = initialHeaderMetering;
  let capturedModel: string | undefined;

  const inspectUsageChunk = (parsed: unknown): void => {
    if (!isRecord(parsed)) {
      return;
    }
    if (typeof parsed.model === "string" && parsed.model.length > 0) {
      capturedModel = parsed.model;
    }
    if (parsed.usage !== undefined || parsed.neurons !== undefined || parsed.neuron_count !== undefined) {
      const extracted = extractUsageAndMetering(
        parsed.usage,
        parsed,
        response.headers
      );
      if (extracted.usage) {
        capturedUsage = extracted.usage;
      }
      if (extracted.metering) {
        capturedMetering = {
          ...(capturedMetering ?? {}),
          ...extracted.metering
        };
      }
    }
  };

  const notifyComplete = async (
    outcome: SseStreamFinalReport["outcome"],
    errorCode?: string
  ): Promise<void> => {
    if (reportedComplete || !onComplete) {
      return;
    }
    reportedComplete = true;
    try {
      await onComplete({
        provider,
        model: capturedModel,
        outcome,
        usage: capturedUsage,
        metering: capturedMetering,
        errorCode
      });
    } catch {
      // Never break stream teardown if usage settlement fails.
    }
  };

  const cleanup = async (abortUpstream = false): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    if (abortUpstream) {
      abortHandle.abort(new Error("Client cancelled streaming response."));
    }
    abortHandle.cleanup();
    try {
      await reader.cancel();
    } catch {
      // Reader may already be closed or errored.
    }
  };

  const drainCompleteEvents = (): string[] => {
    const events: string[] = [];
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary === -1) {
        break;
      }
      const rawBlock = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = parseSseEventBlock(rawBlock);
      if (data !== null) {
        events.push(data);
      }
    }
    return events;
  };

  const readMore = async (): Promise<string[]> => {
    const { value, done } = await reader.read();
    if (done) {
      upstreamDone = true;
      buffer += decoder.decode().replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const tailEvents = drainCompleteEvents();
      if (buffer.trim().length > 0) {
        const tailData = parseSseEventBlock(buffer);
        buffer = "";
        if (tailData !== null) {
          tailEvents.push(tailData);
        }
      }
      return tailEvents;
    }
    buffer += decoder
      .decode(value, { stream: true })
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    return drainCompleteEvents();
  };

  // Peek only until the first valid non-error SSE event arrives.
  try {
    while (firstEvent === null && !upstreamDone) {
      const events = await readMore();
      for (let i = 0; i < events.length; i++) {
        const data = events[i];
        if (data === undefined) {
          continue;
        }
        if (data === "[DONE]") {
          firstEvent = data;
          sawDoneMarker = true;
          break;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          throw new ProviderAdapterError(
            provider,
            `Provider "${provider}" emitted malformed SSE JSON before first event.`,
            "invalid_provider_stream",
            502,
            false
          );
        }
        const embeddedErr = extractSseEmbeddedError(provider, parsed, secrets);
        if (embeddedErr) {
          throw embeddedErr;
        }
        inspectUsageChunk(parsed);
        firstEvent = data;
        for (let j = i + 1; j < events.length; j++) {
          const rest = events[j];
          if (rest !== undefined) {
            pendingEvents.push(rest);
          }
        }
        break;
      }
    }
  } catch (err) {
    await cleanup(false);
    throw mapAbortOrNetworkError(provider, err, abortHandle, secrets);
  }

  if (firstEvent === null) {
    await cleanup(false);
    throw new ProviderAdapterError(
      provider,
      `Provider "${provider}" closed the stream before emitting any events.`,
      "empty_provider_stream",
      502,
      true
    );
  }

  const emitDataEvent = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    data: string
  ): Promise<boolean> => {
    if (data === "[DONE]") {
      sawDoneMarker = true;
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      await cleanup(false);
      await notifyComplete("completed");
      controller.close();
      return true;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      controller.enqueue(
        formatSseErrorEvent(
          `Provider "${provider}" emitted malformed SSE JSON mid-stream.`,
          "invalid_provider_stream"
        )
      );
      await cleanup(false);
      await notifyComplete("error", "invalid_provider_stream");
      controller.close();
      return true;
    }

    const embeddedErr = extractSseEmbeddedError(provider, parsed, secrets);
    if (embeddedErr) {
      controller.enqueue(formatSseErrorEvent(embeddedErr.message, embeddedErr.code));
      await cleanup(false);
      await notifyComplete("error", embeddedErr.code);
      controller.close();
      return true;
    }

    inspectUsageChunk(parsed);
    controller.enqueue(encoder.encode(`data: ${data}\n\n`));
    return false;
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(`data: ${firstEvent}\n\n`));
      if (firstEvent === "[DONE]") {
        await cleanup(false);
        await notifyComplete("completed");
        controller.close();
      }
    },

    async pull(controller) {
      if (closed) {
        return;
      }
      try {
        while (pendingEvents.length > 0 && !closed) {
          const next = pendingEvents.shift();
          if (next !== undefined) {
            const ended = await emitDataEvent(controller, next);
            if (ended) {
              return;
            }
          }
          return;
        }

        while (!upstreamDone && !closed) {
          const events = await readMore();
          if (events.length === 0) {
            continue;
          }
          for (const data of events) {
            pendingEvents.push(data);
          }
          const next = pendingEvents.shift();
          if (next !== undefined) {
            await emitDataEvent(controller, next);
          }
          return;
        }

        if (!closed) {
          if (!sawDoneMarker) {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
          await cleanup(false);
          await notifyComplete("completed");
          controller.close();
        }
      } catch (err) {
        if (!closed) {
          const mapped = mapAbortOrNetworkError(provider, err, abortHandle, secrets);
          if (!abortHandle.wasExternallyAborted()) {
            controller.enqueue(formatSseErrorEvent(mapped.message, mapped.code));
          }
          await cleanup(false);
          await notifyComplete(
            abortHandle.wasExternallyAborted() ? "cancelled" : "error",
            mapped.code
          );
          controller.close();
        }
      }
    },

    async cancel() {
      await cleanup(true);
      await notifyComplete("cancelled", "client_cancelled");
    }
  });
}
