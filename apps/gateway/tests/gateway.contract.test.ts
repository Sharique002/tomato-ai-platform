import { describe, expect, it } from "vitest";
import {
  HealthResponseSchema,
  OpenAiErrorEnvelopeSchema
} from "@tomato-ai/contracts";
import { createApp } from "../src/app";

const TEST_ENV = {
  ENVIRONMENT: "test",
  SERVICE_VERSION: "0.1.0"
};

describe("@tomato-ai/gateway contract tests", () => {
  it("GET /health returns a schema-valid response with x-request-id and honest capability lists", async () => {
    const app = createApp();
    const res = await app.request("/health", {}, TEST_ENV);

    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();

    const parsed = HealthResponseSchema.parse(await res.json());
    expect(parsed.status).toBe("ok");
    expect(parsed.environment).toBe("test");
    expect(parsed.capabilities.implemented).toContain("health");
    expect(parsed.capabilities.notImplemented).toContain("groq-http-adapter");
  });

  it("propagates a safe caller-supplied x-request-id and replaces unsafe values", async () => {
    const app = createApp();

    const safeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "req_safe-123.abc" } },
      TEST_ENV
    );
    expect(safeRes.headers.get("x-request-id")).toBe("req_safe-123.abc");

    const unsafeRes = await app.request(
      "/health",
      { headers: { "x-request-id": "bad header with spaces!" } },
      TEST_ENV
    );
    const replaced = unsafeRes.headers.get("x-request-id");
    expect(replaced).toBeTruthy();
    expect(replaced).not.toBe("bad header with spaces!");
  });

  it("GET / lists service metadata without claiming provider adapters are implemented", async () => {
    const app = createApp();
    const res = await app.request("/", {}, TEST_ENV);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      providersRegistered: Array<{ id: string; implemented: boolean }>;
    };
    expect(body.status).toBe("foundation_skeleton");
    expect(body.providersRegistered).toHaveLength(2);
    expect(body.providersRegistered.every((p) => p.implemented === false)).toBe(
      true
    );
  });

  it("GET /v1/models returns 501 with an OpenAI-compatible error envelope", async () => {
    const app = createApp();
    const res = await app.request("/v1/models", {}, TEST_ENV);

    expect(res.status).toBe(501);
    const body = OpenAiErrorEnvelopeSchema.parse(await res.json());
    expect(body.error.type).toBe("not_implemented_error");
    expect(body.error.code).toBe("models_not_implemented");
  });

  it("POST /v1/chat/completions rejects malformed JSON and invalid schemas with 400", async () => {
    const app = createApp();

    const badJsonRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json"
      },
      TEST_ENV
    );
    expect(badJsonRes.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await badJsonRes.json()).error.code).toBe(
      "invalid_json"
    );

    const badSchemaRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "llama-3.1-8b-instant", messages: [] })
      },
      TEST_ENV
    );
    expect(badSchemaRes.status).toBe(400);
    const err = OpenAiErrorEnvelopeSchema.parse(await badSchemaRes.json());
    expect(err.error.type).toBe("invalid_request_error");
    expect(err.error.param).toBe("messages");
  });

  it("POST /v1/chat/completions returns 501 for valid requests until adapters are implemented", async () => {
    const app = createApp();
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "ping" }]
        })
      },
      TEST_ENV
    );

    expect(res.status).toBe(501);
    const err = OpenAiErrorEnvelopeSchema.parse(await res.json());
    expect(err.error.type).toBe("not_implemented_error");
    expect(err.error.code).toBe("chat_completions_not_implemented");
  });

  it("POST /v1/embeddings validates requests and returns 501 for valid payloads", async () => {
    const app = createApp();

    const invalidRes = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "@cf/baai/bge-small-en-v1.5", input: "" })
      },
      TEST_ENV
    );
    expect(invalidRes.status).toBe(400);
    expect(OpenAiErrorEnvelopeSchema.parse(await invalidRes.json()).error.type).toBe(
      "invalid_request_error"
    );

    const validRes = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "@cf/baai/bge-small-en-v1.5",
          input: "tomato gateway request"
        })
      },
      TEST_ENV
    );
    expect(validRes.status).toBe(501);
    expect(OpenAiErrorEnvelopeSchema.parse(await validRes.json()).error.code).toBe(
      "embeddings_not_implemented"
    );
  });

  it("returns 404 with OpenAI-compatible error envelope for unknown routes", async () => {
    const app = createApp();
    const res = await app.request("/does-not-exist", {}, TEST_ENV);

    expect(res.status).toBe(404);
    const err = OpenAiErrorEnvelopeSchema.parse(await res.json());
    expect(err.error.type).toBe("not_found_error");
    expect(err.error.code).toBe("route_not_found");
  });
});
