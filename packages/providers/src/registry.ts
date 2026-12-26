import type { ProviderId } from "@tomato-ai/contracts";
import {
  isEmbeddingProviderAdapter,
  isLlmProviderAdapter,
  type EmbeddingProviderAdapter,
  type LlmProviderAdapter,
  type RegisteredProviderAdapter
} from "./types";

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, RegisteredProviderAdapter>();

  register(adapter: RegisteredProviderAdapter): this {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Provider "${adapter.id}" is already registered.`);
    }
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  get(id: ProviderId): RegisteredProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): RegisteredProviderAdapter[] {
    return [...this.adapters.values()];
  }

  listChatProviders(): LlmProviderAdapter[] {
    return this.list().filter(isLlmProviderAdapter);
  }

  listEmbeddingProviders(): EmbeddingProviderAdapter[] {
    return this.list().filter(isEmbeddingProviderAdapter);
  }
}
