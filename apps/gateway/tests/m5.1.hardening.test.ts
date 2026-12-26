import { describe, expect, it, vi } from "vitest";
import { OpenAiErrorEnvelopeSchema } from "@tomato-ai/contracts";
import { createApp } from "../src/app";
import {
  compileResponseJsonSchema,
  validateSafeRegexPattern
} from "../src/guardrails/json-schema";
import {
  REDACTED_AADHAAR,
  REDACTED_EMAIL,
  REDACTED_PAN,
  REDACTED_PHONE,
  redactRequestPii
} from "../src/guardrails/pii";
import { createInMemorySemanticCacheRepo } from "./in-memory-cache";
import { createInMemoryTeamRepo } from "./in-memory-repo";

const BASE_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0",
  GROQ_API_KEY: "gsk_mock_m51_key_123456",
  CLOUDFLARE_ACCOUNT_ID: "acct-m51-mock",
  CLOUDFLARE_API_TOKEN: "cf_mock_m51_token_123456",
  SEMANTIC_CACHE_ENABLED: "true"
};

function chatOk(model: string, content: string) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-m51",
      object: "chat.completion",
      created: 1_766_780_000,
      model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

describe("M5.1 nested-field PII redaction and blocked topics", () => {
  it("redacts email, Aadhaar, PAN, and phone inside valid JSON tool_calls arguments without mutating input or breaking JSON/keys", async () => {
    const repo = createInMemoryTeamRepo();
    const cacheRepo = createInMemorySemanticCacheRepo();
    const team = await repo.provisionTeam({ name: "m51-pii", tokenBudget: 10_000 });

    const rawArgs = JSON.stringify({
      customer_email: "alice@secret.org",
      aadhaar: "2345 6789 0123",
      phone: "+91 98765 43210",
      pan: "ABCDE1234F",
      amount: 42
    });
    const reqPayload = {
      model: "groq/openai/gpt-oss-20b",
      stream: false,
      messages: [
        { role: "user", content: "Look up the record." },
        {
          role: "assistant",
          content: null,
          refusal: "Cannot share bob@refusal.example or +1 (415) 555-0199.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "lookup_customer", arguments: rawArgs }
            }
          ]
        },
        { role: "tool", tool_call_id: "call_1", content: "done" }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup_customer",
            description: "Lookup contact help@vendor.org",
            parameters: {
              type: "object",
              properties: {
                customer_email: {
                  type: "string",
                  description: "Example owner: carol@schema.example"
                }
              },
              required: ["customer_email"]
            }
          }
        }
      ]
    };

    // Direct unit check ensures original request is never mutated
    const clonedCheck = structuredClone(reqPayload) as unknown as Parameters<typeof redactRequestPii>[0];
    const directRes = redactRequestPii(clonedCheck);
    expect(directRes.piiDetected).toBe(true);
    expect(clonedCheck.messages[1]?.role === "assistant" && clonedCheck.messages[1].tool_calls?.[0]?.function.arguments).toBe(rawArgs);
    expect(clonedCheck.messages[1]?.role === "assistant" && clonedCheck.messages[1].refusal).toContain("bob@refusal.example");
    expect(clonedCheck.tools?.[0]?.function.description).toContain("help@vendor.org");

    let capturedBody = "";
    let embedCalls = 0;
    const app = createApp({
      teamRepository: repo,
      semanticCacheRepository: cacheRepo,
      fetchImpl: async (input, init) => {
        if (String(input).includes("/ai/v1/embeddings")) {
          embedCalls += 1;
          return new Response("unexpected", { status: 500 });
        }
        capturedBody = String(init?.body);
        return chatOk("openai/gpt-oss-20b", "ok");
      }
    });

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify(reqPayload)
      },
      BASE_ENV
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-cache")).toBe("BYPASS");
    expect(embedCalls).toBe(0);
    expect(cacheRepo.entries).toHaveLength(0);

    const parsedUpstream = JSON.parse(capturedBody) as {
      messages: Array<{
        refusal?: string;
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
      }>;
      tools: Array<{
        function: {
          name: string;
          description: string;
          parameters: { properties: Record<string, { description: string }>; required: string[] };
        };
      }>;
    };

    const sentArgs = JSON.parse(parsedUpstream.messages[1]!.tool_calls![0]!.function.arguments) as Record<string, unknown>;
    expect(parsedUpstream.messages[1]!.tool_calls![0]!.function.name).toBe("lookup_customer");
    expect(sentArgs).toEqual({
      customer_email: REDACTED_EMAIL,
      aadhaar: REDACTED_AADHAAR,
      phone: REDACTED_PHONE,
      pan: REDACTED_PAN,
      amount: 42
    });
    expect(parsedUpstream.messages[1]!.refusal).toContain(REDACTED_EMAIL);
    expect(parsedUpstream.messages[1]!.refusal).toContain(REDACTED_PHONE);
    expect(parsedUpstream.tools[0]!.function.name).toBe("lookup_customer");
    expect(parsedUpstream.tools[0]!.function.description).toContain(REDACTED_EMAIL);
    expect(parsedUpstream.tools[0]!.function.parameters.required).toEqual(["customer_email"]);
    expect(parsedUpstream.tools[0]!.function.parameters.properties.customer_email?.description).toContain(REDACTED_EMAIL);

    for (const secret of [
      "alice@secret.org",
      "2345 6789 0123",
      "98765 43210",
      "ABCDE1234F",
      "bob@refusal.example",
      "415) 555-0199",
      "help@vendor.org",
      "carol@schema.example"
    ]) {
      expect(capturedBody).not.toContain(secret);
    }
  });

  it("redacts malformed JSON tool arguments conservatively and blocks overly deep nested arguments", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ name: "m51-malformed", tokenBudget: 10_000 });
    let capturedBody = "";
    const app = createApp({
      teamRepository: repo,
      fetchImpl: async (_input, init) => {
        capturedBody = String(init?.body);
        return chatOk("openai/gpt-oss-20b", "ok");
      }
    });

    const malformedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [
            { role: "user", content: "continue" },
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "f", arguments: '{"email":"leak@secret.test", broken 2345-6789-0123' }
                }
              ]
            },
            { role: "tool", tool_call_id: "c1", content: "ok" }
          ]
        })
      },
      BASE_ENV
    );
    expect(malformedRes.status).toBe(200);
    expect(capturedBody).toContain(REDACTED_EMAIL);
    expect(capturedBody).toContain(REDACTED_AADHAAR);
    expect(capturedBody).not.toContain("leak@secret.test");
    expect(capturedBody).not.toContain("2345-6789-0123");

    // Deeply nested JSON arguments (> 32) fail closed with 400
    let deepArgs = '"leaf"';
    for (let i = 0; i < 40; i++) deepArgs = `{"a":${deepArgs}}`;
    const deepRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          messages: [
            { role: "user", content: "continue" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "c2", type: "function", function: { name: "f", arguments: deepArgs } }]
            },
            { role: "tool", tool_call_id: "c2", content: "ok" }
          ]
        })
      },
      BASE_ENV
    );
    expect(deepRes.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await deepRes.json()).error.code).toBe(
      "invalid_guardrail_payload"
    );
  });

  it("blocks topics hidden in tool_calls arguments, refusal text, tool descriptions, and parameter descriptions", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({
      name: "m51-blocked",
      blockedTopics: ["insider trading", "medical advice"],
      tokenBudget: 10_000
    });
    const fetchMock = vi.fn<typeof fetch>();
    const app = createApp({ teamRepository: repo, fetchImpl: fetchMock });

    const cases: Array<Record<string, unknown>> = [
      {
        model: "auto",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "t1", type: "function", function: { name: "log", arguments: '{"note":"tips on insider trading"}' } }
            ]
          },
          { role: "tool", tool_call_id: "t1", content: "ok" }
        ]
      },
      {
        model: "auto",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "cannot help", refusal: "No medical advice allowed." }
        ]
      },
      {
        model: "auto",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: { name: "helper", description: "Provides medical advice to users." }
          }
        ]
      },
      {
        model: "auto",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: {
              name: "helper",
              parameters: {
                type: "object",
                properties: {
                  query: { type: "string", description: "Ask about insider trading" }
                }
              }
            }
          }
        ]
      }
    ];

    for (const payload of cases) {
      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
          body: JSON.stringify(payload)
        },
        BASE_ENV
      );
      expect(res.status).toBe(403);
      expect(OpenAiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("blocked_topic");
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await repo.listUsageLedger(team.teamId)).toHaveLength(0);
  });

  it("redacts PII inside response_format.json_schema descriptions BEFORE compiling schemaText for repair prompts", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ name: "m51-repair-pii", tokenBudget: 10_000 });
    const seenBodies: string[] = [];
    let call = 0;
    const app = createApp({
      teamRepository: repo,
      fetchImpl: async (_input, init) => {
        seenBodies.push(String(init?.body));
        call += 1;
        return call === 1
          ? chatOk("openai/gpt-oss-20b", "not valid json")
          : chatOk("openai/gpt-oss-20b", '{"ok":true}');
      }
    });

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          max_completion_tokens: 64,
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "out",
              description: "Owner private@schema.org",
              schema: {
                type: "object",
                properties: { ok: { type: "boolean", description: "Contact +91 98765 43210" } },
                required: ["ok"]
              }
            }
          },
          messages: [{ role: "user", content: "hi" }]
        })
      },
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(seenBodies).toHaveLength(2);
    for (const b of seenBodies) {
      expect(b).not.toContain("private@schema.org");
      expect(b).not.toContain("98765 43210");
      expect(b).toContain(REDACTED_EMAIL);
      expect(b).toContain(REDACTED_PHONE);
    }
  });
});

describe("M5.1 JSON Schema regex safety", () => {
  it("accepts safe patterns and rejects nested quantifiers, ambiguous alternations, unsafe patternProperties, backrefs, lookarounds, large bounds, and invalid regexes", () => {
    expect(validateSafeRegexPattern("^[a-zA-Z0-9_-]+$", "pattern")).toBeNull();
    expect(validateSafeRegexPattern("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", "pattern")).toBeNull();
    expect(validateSafeRegexPattern("^(foo|bar)+$", "pattern")).toBeNull();

    // Dangerous nested quantifiers & ambiguous repeated alternations
    expect(validateSafeRegexPattern("(a+)+", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("((a+)*)+", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("(a|aa)+", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("(a|a?)+", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("(ab|a)+$", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("([a-z]+)*$", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("(.*a){20}", "pattern")).not.toBeNull();

    // Backreferences, lookarounds, oversized quantifier bounds, invalid syntax
    expect(validateSafeRegexPattern("(a+)\\1+", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("(?=a)a", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("a{1,1000}", "pattern")).not.toBeNull();
    expect(validateSafeRegexPattern("[unclosed", "pattern")).not.toBeNull();

    // Valid M5 schema with safe pattern passes
    expect(
      compileResponseJsonSchema("safe_pattern", {
        type: "object",
        properties: { code: { type: "string", pattern: "^[A-Z]{2,5}-[0-9]{1,6}$" } },
        patternProperties: { "^x-[a-z0-9]+$": { type: "string" } },
        required: ["code"]
      }).ok
    ).toBe(true);

    // Unsafe regex in patternProperties rejected
    expect(
      compileResponseJsonSchema("unsafe_pp", {
        type: "object",
        patternProperties: { "(a+)+": { type: "string" } }
      }).ok
    ).toBe(false);
  });

  it("rejects unsafe pattern and patternProperties via POST /v1/chat/completions with 400 invalid_json_schema before calling providers", async () => {
    const repo = createInMemoryTeamRepo();
    const team = await repo.provisionTeam({ name: "m51-regex", tokenBudget: 10_000 });
    const fetchMock = vi.fn<typeof fetch>();
    const app = createApp({ teamRepository: repo, fetchImpl: fetchMock });

    for (const schema of [
      { type: "object", properties: { s: { type: "string", pattern: "(a|aa)+" } } },
      { type: "object", patternProperties: { "(a+)+": { type: "string" } } }
    ]) {
      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
          body: JSON.stringify({
            model: "groq/openai/gpt-oss-20b",
            response_format: { type: "json_schema", json_schema: { name: "bad", schema } },
            messages: [{ role: "user", content: "hi" }]
          })
        },
        BASE_ENV
      );
      expect(res.status).toBe(400);
      expect(OpenAiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("invalid_json_schema");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
