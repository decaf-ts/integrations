/**
 * @module integrations/tests/unit/knowledge/vector-store-registry
 * @summary Unit coverage for the P2-03 vector-store provider registry.
 */
import { describe, it, expect } from "@jest/globals";
import {
  InMemoryKnowledgeVectorStore,
  KnowledgeProviderError,
  KnowledgeVectorStoreRegistry,
  defaultKnowledgeVectorStoreRegistry,
  normalizeKnowledgeBaseConfig,
  resolveKnowledgeVectorStore,
  type KnowledgeVectorStore,
} from "../../../src/knowledge";

const sentinelStore: KnowledgeVectorStore = {
  async upsert(_indexName, vectors) {
    return vectors.map((vector) => vector.id);
  },
  async query() {
    return [];
  },
  async delete() {},
};

describe("KnowledgeVectorStoreRegistry (P2-03)", () => {
  it("always resolves the built-in memory provider", async () => {
    const registry = new KnowledgeVectorStoreRegistry();
    const store = await registry.resolve(
      normalizeKnowledgeBaseConfig({ name: "memory-base", provider: "memory" })
    );
    expect(store).toBeInstanceOf(InMemoryKnowledgeVectorStore);
    expect(registry.has("memory")).toBe(true);
    expect(registry.list()).toContain("memory");
  });

  it("throws KnowledgeProviderError for an unbound provider", async () => {
    const registry = new KnowledgeVectorStoreRegistry();
    await expect(
      registry.resolve(
        normalizeKnowledgeBaseConfig({ name: "qdrant-base", provider: "qdrant" })
      )
    ).rejects.toBeInstanceOf(KnowledgeProviderError);
  });

  it("registers, reports and resolves a custom provider factory", async () => {
    const registry = new KnowledgeVectorStoreRegistry();
    const seen: string[] = [];
    const returned = registry.register("pgvector", (config) => {
      seen.push(config.indexName as string);
      return sentinelStore;
    });
    expect(returned).toBe(registry);
    expect(registry.has("pgvector")).toBe(true);
    expect(registry.list()).toEqual(
      expect.arrayContaining(["memory", "pgvector"])
    );

    const config = normalizeKnowledgeBaseConfig({
      name: "custom-base",
      provider: "pgvector",
    });
    const store = await registry.resolve(config);
    expect(store).toBe(sentinelStore);
    expect(seen).toEqual([config.indexName]);
  });

  it("supports an async custom factory", async () => {
    const registry = new KnowledgeVectorStoreRegistry();
    registry.register("redis", async () => sentinelStore);
    await expect(
      registry.resolve(
        normalizeKnowledgeBaseConfig({ name: "async-base", provider: "redis" })
      )
    ).resolves.toBe(sentinelStore);
  });

  it("resolves through the process-wide default registry", async () => {
    const store = await resolveKnowledgeVectorStore(
      normalizeKnowledgeBaseConfig({ name: "default-base", provider: "memory" })
    );
    expect(store).toBeInstanceOf(InMemoryKnowledgeVectorStore);
    expect(defaultKnowledgeVectorStoreRegistry.has("memory")).toBe(true);
  });
});
