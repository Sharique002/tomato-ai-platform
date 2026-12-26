import {
  MAX_PROMPT_TEMPLATE_BYTES,
  MAX_PROMPT_VARIABLE_VALUE_BYTES,
  MAX_PROMPT_VARIABLES,
  PROMPT_VAR_NAME_REGEX,
  type ChatMessage,
  type PromptVariableSchemaMap,
  type PromptVariableValue
} from "@tomato-ai/contracts";

export const MAX_RENDERED_PROMPT_BYTES = 65_536;
const utf8Encoder = new TextEncoder();

export class PromptRenderError extends Error {
  constructor(
    readonly code:
      | "invalid_prompt_template"
      | "missing_prompt_variable"
      | "unknown_prompt_variable"
      | "invalid_prompt_variable_type"
      | "prompt_size_exceeded",
    message: string
  ) {
    super(message);
    this.name = "PromptRenderError";
  }
}

/**
 * Parses placeholders of the exact form `{{variable_name}}` in a single pass.
 * Rejects unclosed `{{`, stray `}}`, empty braces, nested braces, and invalid identifiers.
 * Never uses eval, new Function, or dynamic code execution.
 */
export function extractTemplatePlaceholders(template: string): string[] {
  if (utf8Encoder.encode(template).length > MAX_PROMPT_TEMPLATE_BYTES) {
    throw new PromptRenderError(
      "prompt_size_exceeded",
      `Prompt template exceeds maximum size of ${MAX_PROMPT_TEMPLATE_BYTES} bytes.`
    );
  }

  const found = new Set<string>();
  let idx = 0;
  while (idx < template.length) {
    const open = template.indexOf("{{", idx);
    const closeStray = template.indexOf("}}", idx);

    if (closeStray !== -1 && (open === -1 || closeStray < open)) {
      throw new PromptRenderError(
        "invalid_prompt_template",
        "Malformed prompt template: unmatched closing delimiter \"}}\"."
      );
    }
    if (open === -1) {
      break;
    }

    const close = template.indexOf("}}", open + 2);
    if (close === -1) {
      throw new PromptRenderError(
        "invalid_prompt_template",
        "Malformed prompt template: unclosed opening delimiter \"{{\"."
      );
    }

    const inner = template.slice(open + 2, close);
    if (inner.includes("{{")) {
      throw new PromptRenderError(
        "invalid_prompt_template",
        "Malformed prompt template: nested delimiters are not permitted."
      );
    }
    const name = inner.trim();
    if (!PROMPT_VAR_NAME_REGEX.test(name)) {
      throw new PromptRenderError(
        "invalid_prompt_template",
        `Malformed prompt placeholder "{{${name.slice(0, 32)}}}".`
      );
    }
    found.add(name);
    idx = close + 2;
  }

  return [...found];
}

/**
 * Validates that both templates are syntactically well-formed and every placeholder
 * is declared in `variableSchema`.
 */
export function validatePromptTemplateDefinition(params: {
  systemTemplate: string;
  userTemplate: string;
  variableSchema: PromptVariableSchemaMap;
}): void {
  const keys = Object.keys(params.variableSchema);
  if (keys.length > MAX_PROMPT_VARIABLES) {
    throw new PromptRenderError(
      "invalid_prompt_template",
      `At most ${MAX_PROMPT_VARIABLES} variables may be declared.`
    );
  }
  const sysVars = extractTemplatePlaceholders(params.systemTemplate);
  const userVars = extractTemplatePlaceholders(params.userTemplate);
  for (const name of [...sysVars, ...userVars]) {
    if (!Object.prototype.hasOwnProperty.call(params.variableSchema, name)) {
      throw new PromptRenderError(
        "invalid_prompt_template",
        `Template placeholder "${name}" is not declared in variable_schema.`
      );
    }
  }
}

function renderSinglePass(
  template: string,
  values: Readonly<Record<string, string>>
): string {
  // Single-pass substitution: replacement strings are inserted literally and never re-parsed.
  return template.replace(/\{\{([^{}]+)\}\}/g, (_match, rawName: string) => {
    const key = rawName.trim();
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      return values[key]!;
    }
    return "";
  });
}

/**
 * Validates supplied variables strictly against `variableSchema` and renders
 * deterministic system/user messages without dynamic code execution or re-interpolation.
 */
export function renderPromptMessages(params: {
  systemTemplate: string;
  userTemplate: string;
  variableSchema: PromptVariableSchemaMap;
  variables: Record<string, PromptVariableValue>;
}): { systemContent: string; userContent: string; messages: ChatMessage[] } {
  validatePromptTemplateDefinition({
    systemTemplate: params.systemTemplate,
    userTemplate: params.userTemplate,
    variableSchema: params.variableSchema
  });

  const suppliedKeys = Object.keys(params.variables);
  if (suppliedKeys.length > MAX_PROMPT_VARIABLES) {
    throw new PromptRenderError(
      "invalid_prompt_variable_type",
      `At most ${MAX_PROMPT_VARIABLES} variables may be supplied.`
    );
  }

  for (const key of suppliedKeys) {
    if (!Object.prototype.hasOwnProperty.call(params.variableSchema, key)) {
      throw new PromptRenderError(
        "unknown_prompt_variable",
        `Unknown prompt variable "${key}".`
      );
    }
  }

  const stringValues: Record<string, string> = {};
  for (const [name, spec] of Object.entries(params.variableSchema)) {
    const hasKey = Object.prototype.hasOwnProperty.call(params.variables, name);
    const val = hasKey ? params.variables[name] : undefined;
    if (val === undefined) {
      if (spec.required) {
        throw new PromptRenderError(
          "missing_prompt_variable",
          `Missing required prompt variable "${name}".`
        );
      }
      stringValues[name] = "";
      continue;
    }

    if (spec.type === "string") {
      if (typeof val !== "string") {
        throw new PromptRenderError(
          "invalid_prompt_variable_type",
          `Prompt variable "${name}" must be a string.`
        );
      }
      if (utf8Encoder.encode(val).length > MAX_PROMPT_VARIABLE_VALUE_BYTES) {
        throw new PromptRenderError(
          "prompt_size_exceeded",
          `Prompt variable "${name}" exceeds maximum size of ${MAX_PROMPT_VARIABLE_VALUE_BYTES} bytes.`
        );
      }
      stringValues[name] = val;
    } else if (spec.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new PromptRenderError(
          "invalid_prompt_variable_type",
          `Prompt variable "${name}" must be a finite number.`
        );
      }
      stringValues[name] = String(val);
    } else if (spec.type === "boolean") {
      if (typeof val !== "boolean") {
        throw new PromptRenderError(
          "invalid_prompt_variable_type",
          `Prompt variable "${name}" must be a boolean.`
        );
      }
      stringValues[name] = val ? "true" : "false";
    }
  }

  const systemContent = renderSinglePass(params.systemTemplate, stringValues);
  const userContent = renderSinglePass(params.userTemplate, stringValues);
  const totalBytes =
    utf8Encoder.encode(systemContent).length + utf8Encoder.encode(userContent).length;
  if (totalBytes > MAX_RENDERED_PROMPT_BYTES) {
    throw new PromptRenderError(
      "prompt_size_exceeded",
      `Rendered prompt exceeds maximum size of ${MAX_RENDERED_PROMPT_BYTES} bytes.`
    );
  }

  const messages: ChatMessage[] = [];
  if (systemContent.trim().length > 0) {
    messages.push({ role: "system", content: systemContent });
  }
  messages.push({ role: "user", content: userContent });
  return { systemContent, userContent, messages };
}
