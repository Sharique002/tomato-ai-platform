import type {
  AssistantToolCall,
  ChatCompletionRequest,
  ChatMessage,
  ChatToolDefinition,
  ResponseFormat
} from "@tomato-ai/contracts";

export const REDACTED_EMAIL = "[REDACTED_EMAIL]";
export const REDACTED_AADHAAR = "[REDACTED_AADHAAR]";
export const REDACTED_PAN = "[REDACTED_PAN]";
export const REDACTED_PHONE = "[REDACTED_PHONE]";
export const MAX_SANITIZE_DEPTH = 32;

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

export class UnsafeGuardrailPayloadError extends Error {
  readonly code = "invalid_guardrail_payload";
  constructor(message: string) {
    super(message);
    this.name = "UnsafeGuardrailPayloadError";
  }
}

export interface PiiCounts {
  email: number;
  aadhaar: number;
  pan: number;
  phone: number;
}

export interface TextPiiRedactionResult {
  readonly text: string;
  readonly piiDetected: boolean;
  readonly counts: PiiCounts;
}

export interface RequestPiiRedactionResult {
  readonly sanitizedRequest: ChatCompletionRequest;
  readonly piiDetected: boolean;
  readonly counts: PiiCounts;
}

// 1. Emails first so numeric local parts are never split by phone/Aadhaar matchers.
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// 2. Aadhaar BEFORE phone detection so 12-digit Aadhaar values are not mangled as phones.
const AADHAAR_GROUPED_REGEX =
  /(?<![+\dA-Za-z])\d{4}[ \t-]\d{4}[ \t-]\d{4}(?![\dA-Za-z])/g;
const AADHAAR_LABELED_UNGROUPED_REGEX =
  /(?<=\baadhaa?r\b[ \t:#=-]{0,6})\d{12}(?!\d)/gi;
const AADHAAR_BARE_REGEX = /(?<![+\dA-Za-z])[2-9]\d{11}(?![\dA-Za-z])/g;
const INDIAN_COUNTRY_CODE_PHONE_12_REGEX = /^91[6-9]\d{9}$/;

// 3. Indian PAN numbers (uppercase standard format; case-insensitive only when explicitly labeled).
const PAN_REGEX = /(?<![A-Za-z0-9])[A-Z]{5}\d{4}[A-Z](?![A-Za-z0-9])/g;
const PAN_LABELED_REGEX =
  /(?<=\bpan\b[ \t:#=-]{0,6})[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])/gi;

// 4. Phone numbers (Indian & international) using horizontal whitespace only (never cross newlines).
const INTL_PLUS_PHONE_REGEX =
  /(?<![A-Za-z0-9])\+\d{1,3}(?:[ \t.-]?(?:\(\d{1,4}\)|\d{1,4})){1,5}(?![A-Za-z0-9])/g;
const INDIAN_PHONE_REGEX =
  /(?<![A-Za-z0-9+])(?:91[ \t.-]?|0)?[6-9]\d{4}[ \t.-]?\d{5}(?![A-Za-z0-9])/g;
const INDIAN_PHONE_3_3_4_REGEX =
  /(?<![A-Za-z0-9+])91[ \t.-]?[6-9]\d{2}[ \t.-]?\d{3}[ \t.-]?\d{4}(?![A-Za-z0-9])/g;
const NA_LOCAL_PHONE_REGEX =
  /(?<![A-Za-z0-9+])(?:\(\d{3}\)[ \t.-]?|\d{3}[ \t.-])\d{3}[ \t.-]\d{4}(?![A-Za-z0-9])/g;

function countDigits(input: string): number {
  let count = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      count += 1;
    }
  }
  return count;
}

function addCounts(target: PiiCounts, delta: PiiCounts): void {
  target.email += delta.email;
  target.aadhaar += delta.aadhaar;
  target.pan += delta.pan;
  target.phone += delta.phone;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic local PII redactor.
 * Ordering: emails -> Aadhaar -> PAN -> phone numbers.
 * Never returns or logs raw matched PII values.
 */
export function redactTextPii(input: string): TextPiiRedactionResult {
  const counts: PiiCounts = { email: 0, aadhaar: 0, pan: 0, phone: 0 };
  let text = input;

  text = text.replace(EMAIL_REGEX, () => {
    counts.email += 1;
    return REDACTED_EMAIL;
  });

  text = text.replace(AADHAAR_GROUPED_REGEX, () => {
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(AADHAAR_LABELED_UNGROUPED_REGEX, () => {
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(AADHAAR_BARE_REGEX, (match) => {
    // Preserve 12-digit Indian mobile numbers prefixed with country code 91 for the phone pass.
    if (INDIAN_COUNTRY_CODE_PHONE_12_REGEX.test(match)) {
      return match;
    }
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(PAN_REGEX, () => {
    counts.pan += 1;
    return REDACTED_PAN;
  });

  text = text.replace(PAN_LABELED_REGEX, () => {
    counts.pan += 1;
    return REDACTED_PAN;
  });

  text = text.replace(INTL_PLUS_PHONE_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits < 10 || digits > 15) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(INDIAN_PHONE_3_3_4_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits !== 12) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(INDIAN_PHONE_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits < 10 || digits > 12) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(NA_LOCAL_PHONE_REGEX, (match) => {
    if (countDigits(match) !== 10) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  const piiDetected =
    counts.email > 0 || counts.aadhaar > 0 || counts.pan > 0 || counts.phone > 0;
  return { text, piiDetected, counts };
}

function redactJsonValuePii(
  value: unknown,
  totalCounts: PiiCounts,
  depth: number
): { value: unknown; piiDetected: boolean } {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new UnsafeGuardrailPayloadError(
      "Nested tool-call arguments exceed maximum safe sanitization depth."
    );
  }
  if (typeof value === "string") {
    const res = redactTextPii(value);
    if (res.piiDetected) {
      addCounts(totalCounts, res.counts);
    }
    return { value: res.text, piiDetected: res.piiDetected };
  }
  if (Array.isArray(value)) {
    let detected = false;
    const out = value.map((item) => {
      const res = redactJsonValuePii(item, totalCounts, depth + 1);
      if (res.piiDetected) detected = true;
      return res.value;
    });
    return { value: out, piiDetected: detected };
  }
  if (isPlainObject(value)) {
    let detected = false;
    const out: Record<string, unknown> = {};
    // Preserve JSON property keys verbatim; redact string values only.
    for (const [k, v] of Object.entries(value)) {
      const res = redactJsonValuePii(v, totalCounts, depth + 1);
      if (res.piiDetected) detected = true;
      out[k] = res.value;
    }
    return { value: out, piiDetected: detected };
  }
  return { value, piiDetected: false };
}

function redactToolArgumentsString(
  rawArgs: string,
  totalCounts: PiiCounts
): { text: string; piiDetected: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    // Malformed JSON arguments: redact raw string conservatively rather than passing PII through.
    const res = redactTextPii(rawArgs);
    if (res.piiDetected) {
      addCounts(totalCounts, res.counts);
    }
    return { text: res.text, piiDetected: res.piiDetected };
  }

  const res = redactJsonValuePii(parsed, totalCounts, 0);
  return {
    text: res.piiDetected ? JSON.stringify(res.value) : rawArgs,
    piiDetected: res.piiDetected
  };
}

function redactSchemaDescriptions(
  node: unknown,
  totalCounts: PiiCounts,
  depth: number
): { node: unknown; piiDetected: boolean } {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new UnsafeGuardrailPayloadError(
      "JSON Schema nesting exceeds maximum safe sanitization depth."
    );
  }
  if (!isPlainObject(node)) {
    return { node, piiDetected: false };
  }

  let detected = false;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_DESCRIPTIVE_KEYS.has(key) && typeof value === "string") {
      const res = redactTextPii(value);
      if (res.piiDetected) {
        detected = true;
        addCounts(totalCounts, res.counts);
      }
      out[key] = res.text;
    } else if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
      const mapOut: Record<string, unknown> = {};
      for (const [childKey, childVal] of Object.entries(value)) {
        const res = redactSchemaDescriptions(childVal, totalCounts, depth + 1);
        if (res.piiDetected) detected = true;
        mapOut[childKey] = res.node;
      }
      out[key] = mapOut;
    } else if (SCHEMA_SUB_KEYS.has(key) && isPlainObject(value)) {
      const res = redactSchemaDescriptions(value, totalCounts, depth + 1);
      if (res.piiDetected) detected = true;
      out[key] = res.node;
    } else if (key === "items") {
      if (Array.isArray(value)) {
        out[key] = value.map((item) => {
          const res = redactSchemaDescriptions(item, totalCounts, depth + 1);
          if (res.piiDetected) detected = true;
          return res.node;
        });
      } else if (isPlainObject(value)) {
        const res = redactSchemaDescriptions(value, totalCounts, depth + 1);
        if (res.piiDetected) detected = true;
        out[key] = res.node;
      } else {
        out[key] = value;
      }
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      out[key] = value.map((item) => {
        const res = redactSchemaDescriptions(item, totalCounts, depth + 1);
        if (res.piiDetected) detected = true;
        return res.node;
      });
    } else {
      // Preserve identifiers, keys, types, required, enum, const, default, $ref, pattern verbatim.
      out[key] = value;
    }
  }

  return { node: out, piiDetected: detected };
}

/**
 * Redacts supported text fields across the request (messages, refusal, tool-call arguments,
 * tool/schema descriptions, message names, and user field) without mutating the input object.
 */
export function redactRequestPii(
  request: ChatCompletionRequest
): RequestPiiRedactionResult {
  const totalCounts: PiiCounts = { email: 0, aadhaar: 0, pan: 0, phone: 0 };
  let piiDetected = false;

  const applyText = (value: string): string => {
    const res = redactTextPii(value);
    if (res.piiDetected) {
      piiDetected = true;
      addCounts(totalCounts, res.counts);
    }
    return res.text;
  };

  const messages: ChatMessage[] = request.messages.map((msg) => {
    const next: Record<string, unknown> = { ...msg };
    if (typeof msg.content === "string") {
      next.content = applyText(msg.content);
    }
    if (typeof msg.name === "string") {
      next.name = applyText(msg.name);
    }
    if (msg.role === "assistant") {
      if (typeof msg.refusal === "string") {
        next.refusal = applyText(msg.refusal);
      }
      if (Array.isArray(msg.tool_calls)) {
        const nextCalls: AssistantToolCall[] = msg.tool_calls.map((tc) => {
          const argRes = redactToolArgumentsString(tc.function.arguments, totalCounts);
          if (argRes.piiDetected) {
            piiDetected = true;
          }
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: argRes.text
            }
          };
        });
        next.tool_calls = nextCalls;
      }
    }
    return next as ChatMessage;
  });

  let tools: ChatToolDefinition[] | undefined = request.tools;
  if (Array.isArray(request.tools)) {
    tools = request.tools.map((tool) => {
      const nextFn = { ...tool.function };
      if (typeof nextFn.description === "string") {
        nextFn.description = applyText(nextFn.description);
      }
      if (nextFn.parameters !== undefined) {
        const paramRes = redactSchemaDescriptions(nextFn.parameters, totalCounts, 0);
        if (paramRes.piiDetected) {
          piiDetected = true;
        }
        nextFn.parameters = paramRes.node as Record<string, unknown>;
      }
      return { ...tool, function: nextFn };
    });
  }

  let responseFormat: ResponseFormat | undefined = request.response_format;
  if (request.response_format?.type === "json_schema") {
    const nextSpec = { ...request.response_format.json_schema };
    if (typeof nextSpec.description === "string") {
      nextSpec.description = applyText(nextSpec.description);
    }
    const schemaRes = redactSchemaDescriptions(nextSpec.schema, totalCounts, 0);
    if (schemaRes.piiDetected) {
      piiDetected = true;
    }
    nextSpec.schema = schemaRes.node as Record<string, unknown>;
    responseFormat = {
      type: "json_schema",
      json_schema: nextSpec
    };
  }

  const user = typeof request.user === "string" ? applyText(request.user) : request.user;

  return {
    sanitizedRequest: {
      ...request,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(responseFormat !== undefined ? { response_format: responseFormat } : {}),
      ...(user !== undefined ? { user } : {})
    },
    piiDetected,
    counts: totalCounts
  };
}
