import type { ChatCompletionRequest } from "@tomato-ai/contracts";
import { MAX_SANITIZE_DEPTH, UnsafeGuardrailPayloadError } from "./pii";

const NON_ALNUM_RUN_REGEX = /[^\p{L}\p{N}]+/gu;
const SCHEMA_DESCRIPTIVE_KEYS = new Set(["description", "title", "$comment"]);
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas"
]);
const SCHEMA_SUB_KEYS = new Set([
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames"
]);
const SCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes text for safe, deterministic word/phrase matching without dynamic RegExp.
 */
export function normalizeForTopicMatch(text: string): string {
  return text.toLowerCase().replace(NON_ALNUM_RUN_REGEX, " ").trim();
}

function textMatchesAnyNeedle(text: string, needles: readonly string[]): boolean {
  if (text.length === 0) {
    return false;
  }
  const norm = normalizeForTopicMatch(text);
  if (norm.length === 0) {
    return false;
  }
  const padded = ` ${norm} `;
  for (const needle of needles) {
    if (padded.includes(needle)) {
      return true;
    }
  }
  return false;
}

function jsonValueMatchesTopic(
  value: unknown,
  needles: readonly string[],
  depth: number
): boolean {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new UnsafeGuardrailPayloadError(
      "Nested tool-call arguments exceed maximum safe policy-inspection depth."
    );
  }
  if (typeof value === "string") {
    return textMatchesAnyNeedle(value, needles);
  }
  if (Array.isArray(value)) {
    return value.some((item) => jsonValueMatchesTopic(item, needles, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (textMatchesAnyNeedle(k, needles) || jsonValueMatchesTopic(v, needles, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function toolArgumentsMatchTopic(rawArgs: string, needles: readonly string[]): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    return textMatchesAnyNeedle(rawArgs, needles);
  }
  return jsonValueMatchesTopic(parsed, needles, 0);
}

function schemaDescriptionsMatchTopic(
  node: unknown,
  needles: readonly string[],
  depth: number
): boolean {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new UnsafeGuardrailPayloadError(
      "JSON Schema nesting exceeds maximum safe policy-inspection depth."
    );
  }
  if (!isPlainObject(node)) {
    return false;
  }

  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_DESCRIPTIVE_KEYS.has(key) && typeof value === "string") {
      if (textMatchesAnyNeedle(value, needles)) {
        return true;
      }
    } else if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
      for (const child of Object.values(value)) {
        if (schemaDescriptionsMatchTopic(child, needles, depth + 1)) {
          return true;
        }
      }
    } else if (SCHEMA_SUB_KEYS.has(key) && isPlainObject(value)) {
      if (schemaDescriptionsMatchTopic(value, needles, depth + 1)) {
        return true;
      }
    } else if (key === "items") {
      if (Array.isArray(value)) {
        if (value.some((item) => schemaDescriptionsMatchTopic(item, needles, depth + 1))) {
          return true;
        }
      } else if (isPlainObject(value)) {
        if (schemaDescriptionsMatchTopic(value, needles, depth + 1)) {
          return true;
        }
      }
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      if (value.some((item) => schemaDescriptionsMatchTopic(item, needles, depth + 1))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether any client-supplied text field (messages, refusal, tool-call arguments,
 * tool/schema descriptions, message names, or user field) contains a blocked topic word or phrase.
 * Returns only a boolean so callers never echo internal policy terms or prompt text.
 */
export function hasBlockedTopic(
  request: ChatCompletionRequest,
  blockedTopics: readonly string[]
): boolean {
  if (!blockedTopics || blockedTopics.length === 0) {
    return false;
  }

  const needles: string[] = [];
  for (const topic of blockedTopics) {
    const norm = normalizeForTopicMatch(topic);
    if (norm.length > 0) {
      needles.push(` ${norm} `);
    }
  }
  if (needles.length === 0) {
    return false;
  }

  for (const msg of request.messages) {
    if (typeof msg.content === "string" && textMatchesAnyNeedle(msg.content, needles)) {
      return true;
    }
    if (typeof msg.name === "string" && textMatchesAnyNeedle(msg.name, needles)) {
      return true;
    }
    if (msg.role === "assistant") {
      if (typeof msg.refusal === "string" && textMatchesAnyNeedle(msg.refusal, needles)) {
        return true;
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (toolArgumentsMatchTopic(tc.function.arguments, needles)) {
            return true;
          }
        }
      }
    }
  }

  if (Array.isArray(request.tools)) {
    for (const tool of request.tools) {
      if (
        typeof tool.function.description === "string" &&
        textMatchesAnyNeedle(tool.function.description, needles)
      ) {
        return true;
      }
      if (
        tool.function.parameters !== undefined &&
        schemaDescriptionsMatchTopic(tool.function.parameters, needles, 0)
      ) {
        return true;
      }
    }
  }

  if (request.response_format?.type === "json_schema") {
    const spec = request.response_format.json_schema;
    if (
      typeof spec.description === "string" &&
      textMatchesAnyNeedle(spec.description, needles)
    ) {
      return true;
    }
    if (schemaDescriptionsMatchTopic(spec.schema, needles, 0)) {
      return true;
    }
  }

  if (typeof request.user === "string" && textMatchesAnyNeedle(request.user, needles)) {
    return true;
  }

  return false;
}
