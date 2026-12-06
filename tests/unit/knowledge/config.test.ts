/**
 * @module integrations/tests/unit/knowledge/config
 * @summary Unit coverage for the P2-03 knowledge configuration normalization
 * and projection helpers.
 */
import { describe, it, expect } from "@jest/globals";
import {
  KNOWLEDGE_DEFAULT_CHUNK_OVERLAP,
  KNOWLEDGE_DEFAULT_CHUNK_SIZE,
  KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION,
  KNOWLEDGE_DEFAULT_TOP_K,
  knowledgeBaseConfigFromParameters,
  knowledgeIndexNameFor,
  knowledgeResourceDescriptorOf,
  mergeKnowledgeBaseConfig,
  normalizeKnowledgeBaseConfig,
  normalizeKnowledgeChunking,
  normalizeKnowledgeEmbedding,
  type KnowledgeBaseConfig,
} from "../../../src/knowledge";
import { KnowledgeValidationError } from "../../../src/knowledge";

describe("normalizeKnowledgeChunking (P2-03)", () => {
  it("applies the default size, overlap and fixed splitter", () => {
    const normalized = normalizeKnowledgeChunking();
    expect(normalized).toEqual({
      size: KNOWLEDGE_DEFAULT_CHUNK_SIZE,
      overlap: KNOWLEDGE_DEFAULT_CHUNK_OVERLAP,
      splitter: "fixed",
    });
  });

  it("caps the default overlap at a quarter of a small chunk", () => {
    const normalized = normalizeKnowledgeChunking({ size: 40 });
    expect(normalized.size).toBe(40);
    expect(normalized.overlap).toBe(10);
    expect(normalized.splitter).toBe("fixed");
  });

  it("keeps an explicit overlap and splitter", () => {
    expect(
      normalizeKnowledgeChunking({ size: 100, overlap: 20, splitter: "sentence" })
    ).toEqual({ size: 100, overlap: 20, splitter: "sentence" });
  });

  it("rejects an overlap that is not smaller than the size", () => {
    expect(() =>
      normalizeKnowledgeChunking({ size: 10, overlap: 20 })
    ).toThrow(KnowledgeValidationError);
    expect(() =>
      normalizeKnowledgeChunking({ size: 10, overlap: 10 })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects an unsupported splitter", () => {
    expect(() =>
      normalizeKnowledgeChunking({ size: 100, splitter: "word" as never })
    ).toThrow(KnowledgeValidationError);
  });
});

describe("normalizeKnowledgeEmbedding (P2-03)", () => {
  it("returns undefined when there is no embedding configuration", () => {
    expect(normalizeKnowledgeEmbedding()).toBeUndefined();
    expect(normalizeKnowledgeEmbedding(null)).toBeUndefined();
  });

  it("normalizes a valid embedding configuration", () => {
    expect(
      normalizeKnowledgeEmbedding({
        provider: "hash",
        modelId: "default",
        dimension: 32,
        batchSize: 8,
        credentialRef: { name: "openai-key" },
      })
    ).toEqual({
      provider: "hash",
      modelId: "default",
      dimension: 32,
      batchSize: 8,
      credentialRef: { name: "openai-key" },
    });
  });

  it("rejects a missing provider or modelId", () => {
    expect(() =>
      normalizeKnowledgeEmbedding({ provider: "", modelId: "m" })
    ).toThrow(KnowledgeValidationError);
    expect(() =>
      normalizeKnowledgeEmbedding({ provider: "hash", modelId: "  " })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects a non-positive dimension or batchSize", () => {
    expect(() =>
      normalizeKnowledgeEmbedding({
        provider: "hash",
        modelId: "m",
        dimension: 0,
      })
    ).toThrow(KnowledgeValidationError);
    expect(() =>
      normalizeKnowledgeEmbedding({
        provider: "hash",
        modelId: "m",
        batchSize: 1.5,
      })
    ).toThrow(KnowledgeValidationError);
  });
});

describe("normalizeKnowledgeBaseConfig (P2-03)", () => {
  it("applies the default provider, metric, dimension, topK and chunking", () => {
    const normalized = normalizeKnowledgeBaseConfig({
      name: "Default Base",
      provider: "memory",
    });
    expect(normalized.name).toBe("Default Base");
    expect(normalized.provider).toBe("memory");
    expect(normalized.metric).toBe("cosine");
    expect(normalized.topK).toBe(KNOWLEDGE_DEFAULT_TOP_K);
    expect(normalized.dimension).toBeUndefined();
    expect(normalized.chunking).toEqual({
      size: KNOWLEDGE_DEFAULT_CHUNK_SIZE,
      overlap: KNOWLEDGE_DEFAULT_CHUNK_OVERLAP,
      splitter: "fixed",
    });
    expect(normalized.indexName).toBe(knowledgeIndexNameFor("Default Base"));
  });

  it("defaults the provider to memory when omitted", () => {
    const normalized = normalizeKnowledgeBaseConfig({
      name: "Omitted Provider",
    } as KnowledgeBaseConfig);
    expect(normalized.provider).toBe("memory");
  });

  it("projects the embedding dimension onto the base dimension", () => {
    const normalized = normalizeKnowledgeBaseConfig({
      name: "Embedding Base",
      provider: "memory",
      embedding: { provider: "hash", modelId: "m", dimension: 48 },
    });
    expect(normalized.dimension).toBe(48);
  });

  it("produces a deterministic, collision-resistant index name", () => {
    expect(knowledgeIndexNameFor("Same Name")).toBe(
      knowledgeIndexNameFor("Same Name")
    );
    expect(knowledgeIndexNameFor("Same Name")).toMatch(/^kb-same-name-[0-9a-f]{8}$/);
    // Distinct names that sanitize to the same slug still differ by hash.
    expect(knowledgeIndexNameFor("A/B")).not.toBe(knowledgeIndexNameFor("A B"));
  });

  it("rejects an empty name", () => {
    expect(() =>
      normalizeKnowledgeBaseConfig({ name: "   ", provider: "memory" })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects an unsupported provider", () => {
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "bad-provider",
        provider: "nope" as never,
      })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects an unsupported metric", () => {
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "bad-metric",
        provider: "memory",
        metric: "manhattan" as never,
      })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects an invalid dimension or topK", () => {
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "bad-dimension",
        provider: "memory",
        dimension: 0,
      })
    ).toThrow(KnowledgeValidationError);
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "fractional-dimension",
        provider: "memory",
        dimension: 3.5,
      })
    ).toThrow(KnowledgeValidationError);
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "bad-topk",
        provider: "memory",
        topK: 0,
      })
    ).toThrow(KnowledgeValidationError);
  });

  it("rejects an invalid chunking window", () => {
    expect(() =>
      normalizeKnowledgeBaseConfig({
        name: "bad-chunking",
        provider: "memory",
        chunking: { size: 10, overlap: 20 },
      })
    ).toThrow(KnowledgeValidationError);
  });
});

describe("knowledgeBaseConfigFromParameters (P2-03)", () => {
  it("defaults the name to the node id", () => {
    const config = knowledgeBaseConfigFromParameters({}, "node-knowledge");
    expect(config.name).toBe("node-knowledge");
  });

  it("maps flat parameters into a configuration", () => {
    const config = knowledgeBaseConfigFromParameters(
      {
        name: "from-params",
        provider: "memory",
        chunkSize: 20,
        chunkOverlap: 5,
        splitter: "sentence",
        embeddingProvider: "hash",
        embeddingModel: "flat-model",
        dimension: 16,
        topK: 3,
        metadata: { source: "unit" },
      },
      "node-1"
    );
    expect(config).toMatchObject({
      name: "from-params",
      provider: "memory",
      dimension: 16,
      topK: 3,
      chunking: { size: 20, overlap: 5, splitter: "sentence" },
      embedding: {
        provider: "hash",
        modelId: "flat-model",
        dimension: 16,
      },
      metadata: { source: "unit" },
    });
  });
});

describe("mergeKnowledgeBaseConfig (P2-03)", () => {
  it("lets inline overrides win and merges metadata", () => {
    const base = normalizeKnowledgeBaseConfig({
      name: "base",
      provider: "memory",
      metadata: { a: 1, b: 2 },
      chunking: { size: 100 },
    });
    const merged = mergeKnowledgeBaseConfig(base, {
      name: "merged",
      metadata: { b: 3, c: 4 },
    });
    expect(merged.name).toBe("merged");
    expect(merged.metadata).toEqual({ a: 1, b: 3, c: 4 });
    expect(merged.chunking).toEqual(base.chunking);
  });
});

describe("knowledgeResourceDescriptorOf (P2-03)", () => {
  it("emits a JSON-safe mastra.knowledge descriptor without credential refs", () => {
    const config = normalizeKnowledgeBaseConfig({
      name: "descriptor-base",
      provider: "memory",
      topK: 4,
      metadata: { team: "qa" },
      embedding: {
        provider: "openai",
        modelId: "text-embedding-3-small",
        dimension: KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION,
        credentialRef: { name: "openai-key" },
      },
    });
    const descriptor = knowledgeResourceDescriptorOf(config);
    expect(descriptor).toMatchObject({
      type: "mastra.knowledge",
      name: "descriptor-base",
      provider: "memory",
      indexName: config.indexName,
      metric: "cosine",
      topK: 4,
      metadata: { team: "qa" },
      embedding: {
        provider: "openai",
        modelId: "text-embedding-3-small",
        dimension: KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION,
      },
    });
    expect(JSON.stringify(descriptor)).not.toContain("openai-key");
    expect(JSON.parse(JSON.stringify(descriptor))).toEqual(descriptor);
  });
});
