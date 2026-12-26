import { describe, expect, it } from "vitest";
import {
  NotImplementedProviderError,
  ProviderRegistry,
  createCloudflareWorkersAiAdapterSkeleton,
  createGroqAdapterSkeleton
} from "../src/index";

const TEST_CONTEXT = {
  tenant: {
    teamId: "team_a",
    requestId: "req-test-001"
  }
};

describe("@tomato-ai/providers", () => {
  it("registers Groq and Cloudflare Workers AI skeletons and filters by capability", () => {
    const registry = new ProviderRegistry()
      .register(createGroqAdapterSkeleton())
      .register(createCloudflareWorkersAiAdapterSkeleton());

    expect(registry.list()).toHaveLength(2);
    expect(registry.listChatProviders().map((p) => p.id)).toEqual([
      "groq",
      "cloudflare-workers-ai"
    ]);
    expect(registry.listEmbeddingProviders().map((p) => p.id)).toEqual([
      "cloudflare-workers-ai"
    ]);
  });

  it("rejects duplicate provider registration", () => {
    const registry = new ProviderRegistry().register(createGroqAdapterSkeleton());
    expect(() => registry.register(createGroqAdapterSkeleton())).toThrow(
      /already registered/
    );
  });

  it("reports honest not_implemented health and throws NotImplementedProviderError on invocation", async () => {
    const groq = createGroqAdapterSkeleton();
    const workersAi = createCloudflareWorkersAiAdapterSkeleton();

    expect((await groq.healthCheck()).status).toBe("not_implemented");
    expect((await workersAi.healthCheck()).status).toBe("not_implemented");

    await expect(
      groq.chatCompletion(
        {
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hello" }],
          stream: false
        },
        TEST_CONTEXT
      )
    ).rejects.toBeInstanceOf(NotImplementedProviderError);

    await expect(
      workersAi.chatCompletion(
        {
          model: "@cf/meta/llama-3.1-8b-instruct",
          messages: [{ role: "user", content: "hello" }],
          stream: false
        },
        TEST_CONTEXT
      )
    ).rejects.toBeInstanceOf(NotImplementedProviderError);

    await expect(
      workersAi.createEmbedding(
        {
          model: "@cf/baai/bge-small-en-v1.5",
          input: "tomato gateway request",
          encoding_format: "float"
        },
        TEST_CONTEXT
      )
    ).rejects.toBeInstanceOf(NotImplementedProviderError);
  });

  it("applies default configuration values and validates invalid Groq baseUrl", () => {
    const groq = createGroqAdapterSkeleton();
    expect(groq.config.baseUrl).toBe("https://api.groq.com/openai/v1");
    expect(groq.config.timeoutMs).toBe(30_000);
    expect(Object.isFrozen(groq.config)).toBe(true);

    expect(() =>
      createGroqAdapterSkeleton({ baseUrl: "not-a-valid-url" })
    ).toThrow();
  });
});
