import { Validator } from "@cfworker/json-schema";
import { isSafePattern } from "redos-detector";
import safeRegex from "safe-regex2";

type Draft = "4" | "7" | "2019-09" | "2020-12";
import {
  resolveMaxCompletionTokens,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage
} from "@tomato-ai/contracts";
import {
  estimateRequestTokens,
  type EstimatedRequestTokens
} from "@tomato-ai/providers";
import { redactTextPii } from "./pii";

export const MAX_JSON_SCHEMA_BYTES = 32_768;
export const MAX_JSON_SCHEMA_DEPTH = 16;
export const MAX_JSON_SCHEMA_NODES = 500;
export const MAX_SCHEMA_PATTERN_LENGTH = 256;
export const MAX_SCHEMA_REGEX_QUANTIFIER_BOUND = 64;
export const MAX_REDOS_DETECTOR_SCORE = 50;
export const MAX_REDOS_DETECTOR_STEPS = 2_500;
export const MAX_REDOS_DETECTOR_TIMEOUT_MS = 200;

const BACKREFERENCE_REGEX = /(?:^|[^\\])(?:\\\\)*(?:\\[1-9]|\\k<)/;
const LOOKAROUND_REGEX = /(?:^|[^\\])(?:\\\\)*\(\?(?:=|!|<=|<!)/;
const BOUNDED_QUANTIFIER_REGEX = /\{(\d+)(?:,(\d*))?\}/g;

/**
 * Deterministic, static regex-safety policy for JSON Schema pattern & patternProperties keys.
 * Never executes untrusted patterns; rejects backreferences, lookarounds, large bounds,
 * nested quantifiers (safe-regex2), and ambiguous repeated alternations (redos-detector).
 */
export function validateSafeRegexPattern(
  pattern: string,
  fieldLabel: string
): string | null {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
    return `JSON Schema ${fieldLabel} must be a non-empty string of at most ${MAX_SCHEMA_PATTERN_LENGTH} characters.`;
  }
  if (BACKREFERENCE_REGEX.test(pattern)) {
    return `JSON Schema ${fieldLabel} must not use regex backreferences.`;
  }
  if (LOOKAROUND_REGEX.test(pattern)) {
    return `JSON Schema ${fieldLabel} must not use regex lookaround assertions.`;
  }
  for (const match of pattern.matchAll(BOUNDED_QUANTIFIER_REGEX)) {
    const min = Number(match[1]);
    const maxRaw = match[2];
    if (!Number.isInteger(min) || min > MAX_SCHEMA_REGEX_QUANTIFIER_BOUND) {
      return `JSON Schema ${fieldLabel} quantifier bound exceeds maximum (${MAX_SCHEMA_REGEX_QUANTIFIER_BOUND}).`;
    }
    if (maxRaw !== undefined && maxRaw !== "") {
      const max = Number(maxRaw);
      if (!Number.isInteger(max) || max > MAX_SCHEMA_REGEX_QUANTIFIER_BOUND || max < min) {
        return `JSON Schema ${fieldLabel} quantifier range is invalid or exceeds maximum (${MAX_SCHEMA_REGEX_QUANTIFIER_BOUND}).`;
      }
    }
  }

  try {
    // Syntax check only; never execute the untrusted pattern.
    new RegExp(pattern);
  } catch {
    return `JSON Schema ${fieldLabel} is not a valid regular expression.`;
  }

  try {
    if (!safeRegex(pattern)) {
      return `JSON Schema ${fieldLabel} was rejected as potentially unsafe against catastrophic backtracking.`;
    }
  } catch {
    return `JSON Schema ${fieldLabel} could not be verified as regex-safe.`;
  }

  try {
    const direct = isSafePattern(pattern, {
      maxScore: MAX_REDOS_DETECTOR_SCORE,
      maxSteps: MAX_REDOS_DETECTOR_STEPS,
      timeout: MAX_REDOS_DETECTOR_TIMEOUT_MS
    });
    if (!direct.safe) {
      return `JSON Schema ${fieldLabel} was rejected as potentially unsafe against catastrophic backtracking.`;
    }
    if (!pattern.endsWith("$")) {
      // Also probe anchored form so unanchored patterns like (a+)+ or (a|aa)+ are caught.
      const anchored = isSafePattern(`(?:${pattern})$`, {
        maxScore: MAX_REDOS_DETECTOR_SCORE,
        maxSteps: MAX_REDOS_DETECTOR_STEPS,
        timeout: MAX_REDOS_DETECTOR_TIMEOUT_MS
      });
      if (!anchored.safe) {
        return `JSON Schema ${fieldLabel} was rejected as potentially unsafe against catastrophic backtracking.`;
      }
    }
  } catch {
    return `JSON Schema ${fieldLabel} could not be verified as regex-safe.`;
  }

  return null;
}
export const MAX_REPAIR_FAILED_OUTPUT_CHARS = 4_096;
export const MAX_VALIDATION_ERRORS_REPORTED = 5;
export const MAX_VALIDATION_ERROR_LENGTH = 160;

const ALLOWED_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null"
]);

const SCHEMA_DRAFT_MAP: Record<string, Draft> = {
  "http://json-schema.org/draft-04/schema": "4",
  "http://json-schema.org/draft-04/schema#": "4",
  "https://json-schema.org/draft-04/schema": "4",
  "https://json-schema.org/draft-04/schema#": "4",
  "http://json-schema.org/draft-07/schema": "7",
  "http://json-schema.org/draft-07/schema#": "7",
  "https://json-schema.org/draft-07/schema": "7",
  "https://json-schema.org/draft-07/schema#": "7",
  "https://json-schema.org/draft/2019-09/schema": "2019-09",
  "https://json-schema.org/draft/2019-09/schema#": "2019-09",
  "https://json-schema.org/draft/2020-12/schema": "2020-12",
  "https://json-schema.org/draft/2020-12/schema#": "2020-12"
};

const FORBIDDEN_KEYWORDS = new Set([
  "$dynamicRef",
  "$recursiveRef",
  "$dynamicAnchor",
  "$recursiveAnchor",
  "$vocabulary"
]);

const NON_NEGATIVE_INT_KEYWORDS = [
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties"
] as const;

const OBJECT_MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas"
] as const;

const REMOTE_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const utf8Encoder = new TextEncoder();

export interface CompiledResponseJsonSchema {
  readonly name: string;
  readonly draft: Draft;
  readonly schemaText: string;
  readonly validator: Validator;
}

export type SchemaCompileResult =
  | { readonly ok: true; readonly compiled: CompiledResponseJsonSchema }
  | { readonly ok: false; readonly error: string };

export type StructuredOutputValidationResult =
  | { readonly valid: true; readonly parsed: unknown }
  | { readonly valid: false; readonly errors: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLocalJsonPointer(root: Record<string, unknown>, ref: string): boolean {
  if (!ref.startsWith("#/")) {
    return false;
  }
  const parts = ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return false;
      }
      current = current[idx];
    } else if (isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      return false;
    }
  }
  return isPlainObject(current) || typeof current === "boolean";
}

function validateSchemaNode(
  node: unknown,
  root: Record<string, unknown>,
  depth: number,
  state: { nodes: number },
  draft: Draft
): string | null {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_SCHEMA_NODES) {
    return `JSON Schema exceeds maximum node count (${MAX_JSON_SCHEMA_NODES}).`;
  }
  if (depth > MAX_JSON_SCHEMA_DEPTH) {
    return `JSON Schema exceeds maximum nesting depth (${MAX_JSON_SCHEMA_DEPTH}).`;
  }
  if (typeof node === "boolean") {
    return null;
  }
  if (!isPlainObject(node)) {
    return "JSON Schema nodes must be objects or booleans.";
  }

  for (const key of Object.keys(node)) {
    if (FORBIDDEN_KEYWORDS.has(key)) {
      return `Unsupported JSON Schema keyword "${key}".`;
    }
  }

  if (node.$id !== undefined) {
    if (typeof node.$id !== "string" || REMOTE_SCHEME_REGEX.test(node.$id)) {
      return "Remote or invalid $id values are not permitted in response JSON Schemas.";
    }
  }
  if (node.id !== undefined && draft === "4") {
    if (typeof node.id !== "string" || REMOTE_SCHEME_REGEX.test(node.id)) {
      return "Remote or invalid id values are not permitted in response JSON Schemas.";
    }
  }

  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/")) {
      return "Only local internal JSON Pointer $ref values starting with \"#/\" are permitted.";
    }
    if (!resolveLocalJsonPointer(root, node.$ref)) {
      return `Unresolved local JSON Schema reference "${node.$ref}".`;
    }
  }

  if (node.type !== undefined) {
    if (typeof node.type === "string") {
      if (!ALLOWED_SCHEMA_TYPES.has(node.type)) {
        return `Invalid JSON Schema type "${node.type}".`;
      }
    } else if (Array.isArray(node.type)) {
      if (node.type.length === 0) {
        return "JSON Schema type array must not be empty.";
      }
      const seen = new Set<string>();
      for (const entry of node.type) {
        if (typeof entry !== "string" || !ALLOWED_SCHEMA_TYPES.has(entry) || seen.has(entry)) {
          return "JSON Schema type array must contain unique valid JSON Schema types.";
        }
        seen.add(entry);
      }
    } else {
      return "JSON Schema type must be a string or an array of strings.";
    }
  }

  if (node.required !== undefined) {
    if (
      !Array.isArray(node.required) ||
      !node.required.every((item) => typeof item === "string")
    ) {
      return "JSON Schema required keyword must be an array of strings.";
    }
  }

  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      return "JSON Schema enum keyword must be a non-empty array.";
    }
  }

  if (node.pattern !== undefined) {
    const patternError =
      typeof node.pattern === "string"
        ? validateSafeRegexPattern(node.pattern, "pattern")
        : "JSON Schema pattern must be a string.";
    if (patternError) {
      return patternError;
    }
  }

  for (const key of NON_NEGATIVE_INT_KEYWORDS) {
    if (node[key] !== undefined) {
      const val = node[key];
      if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
        return `JSON Schema keyword "${key}" must be a non-negative integer.`;
      }
    }
  }

  for (const key of ["minimum", "maximum", "multipleOf"] as const) {
    if (node[key] !== undefined) {
      const val = node[key];
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return `JSON Schema keyword "${key}" must be a finite number.`;
      }
      if (key === "multipleOf" && val <= 0) {
        return 'JSON Schema keyword "multipleOf" must be greater than zero.';
      }
    }
  }

  for (const key of ["exclusiveMinimum", "exclusiveMaximum"] as const) {
    if (node[key] !== undefined) {
      const val = node[key];
      const ok =
        draft === "4"
          ? typeof val === "boolean"
          : typeof val === "number" && Number.isFinite(val);
      if (!ok) {
        return `JSON Schema keyword "${key}" has an invalid value for Draft ${draft}.`;
      }
    }
  }

  for (const mapKey of OBJECT_MAP_KEYWORDS) {
    if (node[mapKey] !== undefined) {
      if (!isPlainObject(node[mapKey])) {
        return `JSON Schema keyword "${mapKey}" must be an object.`;
      }
      for (const [entryKey, child] of Object.entries(node[mapKey] as Record<string, unknown>)) {
        if (mapKey === "patternProperties") {
          const patternErr = validateSafeRegexPattern(entryKey, "patternProperties key");
          if (patternErr) return patternErr;
        }
        const err = validateSchemaNode(child, root, depth + 1, state, draft);
        if (err) return err;
      }
    }
  }

  if (node.additionalProperties !== undefined) {
    const err = validateSchemaNode(
      node.additionalProperties,
      root,
      depth + 1,
      state,
      draft
    );
    if (err) return err;
  }

  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      for (const item of node.items) {
        const err = validateSchemaNode(item, root, depth + 1, state, draft);
        if (err) return err;
      }
    } else {
      const err = validateSchemaNode(node.items, root, depth + 1, state, draft);
      if (err) return err;
    }
  }

  if (node.prefixItems !== undefined) {
    if (!Array.isArray(node.prefixItems)) {
      return 'JSON Schema keyword "prefixItems" must be an array.';
    }
    for (const item of node.prefixItems) {
      const err = validateSchemaNode(item, root, depth + 1, state, draft);
      if (err) return err;
    }
  }

  for (const combo of ["allOf", "anyOf", "oneOf"] as const) {
    if (node[combo] !== undefined) {
      if (!Array.isArray(node[combo]) || node[combo].length === 0) {
        return `JSON Schema keyword "${combo}" must be a non-empty array.`;
      }
      for (const branch of node[combo] as unknown[]) {
        const err = validateSchemaNode(branch, root, depth + 1, state, draft);
        if (err) return err;
      }
    }
  }

  for (const sub of ["not", "if", "then", "else", "contains", "propertyNames"] as const) {
    if (node[sub] !== undefined) {
      const err = validateSchemaNode(node[sub], root, depth + 1, state, draft);
      if (err) return err;
    }
  }

  return null;
}

/**
 * Validates and compiles a response JSON Schema locally with zero remote fetches
 * and zero eval/new Function (Cloudflare Workers compatible via @cfworker/json-schema).
 */
export function compileResponseJsonSchema(
  name: string,
  schema: Record<string, unknown>
): SchemaCompileResult {
  if (!isPlainObject(schema)) {
    return { ok: false, error: "response_format.json_schema.schema must be an object." };
  }

  let schemaText: string;
  try {
    schemaText = JSON.stringify(schema);
  } catch {
    return { ok: false, error: "response_format.json_schema.schema must be JSON-serializable." };
  }

  if (utf8Encoder.encode(schemaText).length > MAX_JSON_SCHEMA_BYTES) {
    return {
      ok: false,
      error: `JSON Schema exceeds maximum size of ${MAX_JSON_SCHEMA_BYTES} bytes.`
    };
  }

  let draft: Draft = "2020-12";
  if (schema.$schema !== undefined) {
    if (typeof schema.$schema !== "string" || !(schema.$schema in SCHEMA_DRAFT_MAP)) {
      return {
        ok: false,
        error: "Unsupported $schema dialect. Supported drafts: draft-04, draft-07, 2019-09, 2020-12."
      };
    }
    draft = SCHEMA_DRAFT_MAP[schema.$schema]!;
  }

  const state = { nodes: 0 };
  const structuralError = validateSchemaNode(schema, schema, 0, state, draft);
  if (structuralError) {
    return { ok: false, error: structuralError };
  }

  try {
    const validator = new Validator(schema, draft, false);
    return {
      ok: true,
      compiled: {
        name,
        draft,
        schemaText,
        validator
      }
    };
  } catch {
    return {
      ok: false,
      error: "Failed to compile response_format.json_schema.schema."
    };
  }
}

function sanitizeErrorText(raw: string): string {
  const redacted = redactTextPii(raw).text;
  return redacted.length > MAX_VALIDATION_ERROR_LENGTH
    ? `${redacted.slice(0, MAX_VALIDATION_ERROR_LENGTH - 3)}...`
    : redacted;
}

/**
 * Strictly parses assistant message content as JSON and validates it against the compiled schema.
 */
export function validateStructuredOutput(
  compiled: CompiledResponseJsonSchema,
  response: ChatCompletionResponse,
  reasoningOnly: boolean | undefined
): StructuredOutputValidationResult {
  if (reasoningOnly) {
    return { valid: false, errors: ["Response contained reasoning only without JSON output."] };
  }
  const choice = response.choices[0];
  if (!choice || (choice.message.tool_calls && choice.message.tool_calls.length > 0)) {
    return { valid: false, errors: ["Response did not contain a JSON assistant message."] };
  }
  const content = choice.message.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    return { valid: false, errors: ["Assistant message content was empty."] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { valid: false, errors: ["Assistant response was not valid JSON."] };
  }

  const result = compiled.validator.validate(parsed);
  if (result.valid) {
    return { valid: true, parsed };
  }

  const errors = result.errors
    .slice(0, MAX_VALIDATION_ERRORS_REPORTED)
    .map((err) => sanitizeErrorText(`${err.instanceLocation || "#"}: ${err.error}`));
  return {
    valid: false,
    errors: errors.length > 0 ? errors : ["Response did not satisfy the requested JSON Schema."]
  };
}

/**
 * Builds exactly one repair generation request using already-sanitized messages,
 * the JSON Schema, concise validation errors, and a bounded PII-redacted snippet
 * of the failed output when safe.
 */
export function buildSchemaRepairRequest(
  sanitizedRequest: ChatCompletionRequest,
  compiled: CompiledResponseJsonSchema,
  failedResponse: ChatCompletionResponse,
  validationErrors: readonly string[]
): ChatCompletionRequest {
  const messages: ChatMessage[] = sanitizedRequest.messages.map((m) => ({ ...m }));
  const failedContent = failedResponse.choices[0]?.message.content;
  if (
    typeof failedContent === "string" &&
    failedContent.trim().length > 0 &&
    failedContent.length <= MAX_REPAIR_FAILED_OUTPUT_CHARS
  ) {
    messages.push({
      role: "assistant",
      content: redactTextPii(failedContent).text
    });
  }

  const errorSummary = validationErrors.slice(0, MAX_VALIDATION_ERRORS_REPORTED).join("; ");
  messages.push({
    role: "user",
    content: [
      "Your previous response did not match the required JSON Schema.",
      `Validation errors: ${errorSummary}`,
      `Return ONLY valid raw JSON matching this schema (no markdown fences, no extra prose): ${compiled.schemaText}`
    ].join("\n")
  });

  return {
    ...sanitizedRequest,
    messages,
    stream: false,
    temperature: 0,
    max_completion_tokens: resolveMaxCompletionTokens(sanitizedRequest)
  };
}

/**
 * Conservatively estimates token usage for a possible single schema-repair call.
 */
export function estimateRepairRequestTokens(
  sanitizedRequest: ChatCompletionRequest,
  schemaText: string
): EstimatedRequestTokens {
  const gen1 = estimateRequestTokens(sanitizedRequest);
  const failedOutputBytes = Math.min(gen1.outputTokens * 4, MAX_REPAIR_FAILED_OUTPUT_CHARS);
  const repairInstructionBytes = utf8Encoder.encode(schemaText).length + 256;
  const extraInputTokens = Math.ceil((failedOutputBytes + repairInstructionBytes) / 4) + 12;

  return {
    inputTokens: Math.min(gen1.inputTokens + extraInputTokens, 128_000),
    outputTokens: gen1.outputTokens
  };
}

/**
 * Exact non-negative 6-decimal INR addition using integer micro-INR (avoids float drift).
 */
export function addInr6(a: string, b: string): string {
  const toMicro = (val: string): bigint => {
    const trimmed = val.trim();
    const parts = trimmed.split(".");
    const whole = BigInt(parts[0] || "0");
    const frac = (parts[1] || "").padEnd(6, "0").slice(0, 6);
    return whole * 1_000_000n + BigInt(frac);
  };
  const total = toMicro(a) + toMicro(b);
  const whole = total / 1_000_000n;
  const frac = (total % 1_000_000n).toString().padStart(6, "0");
  return `${whole.toString()}.${frac}`;
}
