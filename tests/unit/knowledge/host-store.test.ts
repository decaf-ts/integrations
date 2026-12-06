/**
 * @module integrations/tests/unit/knowledge/host-store
 * @summary P2-03 C: a host-bound vector store registered on a registry is the
 * store the service actually drives for ingest and search.
 */
import { describe, it, expect } from "@jest/globals";
import {
  KnowledgeService,
  KnowledgeVectorStoreRegistry,
  normalizeKnowledgeBaseConfig,
  type KnowledgeMatch,
  type KnowledgeVector,
  type KnowledgeVectorStore,
} from "../../../src/knowledge";

interface UpsertCall {
  indexName: string;
  vectors: readonly KnowledgeVector[];
}

interface QueryCall {
  indexName: string;
  vector: readonly number[];
}

describe("KnowledgeService host-bound vector store (P2-03 C)", () => {
  it("uses the registered custom store for ingest (upsert) and search (query)", async () => {
    const upserts: UpsertCall[] = [];
    const queries: QueryCall[] = [];
    const factoryCalls: string[] = [];
    const matches: KnowledgeMatch[] = [];

    const hostStore: KnowledgeVectorStore = {
      async upsert(indexName, vectors) {
        upserts.push({ indexName, vectors });
        return vectors.map((vector) => vector.id);
      },
      async query(indexName, vector) {
        queries.push({ indexName, vector });
        return matches;
      },
      async delete() {},
    };

    const registry = new KnowledgeVectorStoreRegistry().register(
      "qdrant",
      (config) => {
        factoryCalls.push(config.indexName as string);
        return hostStore;
      }
    );

    const service = new KnowledgeService({ vectorStoreRegistry: registry });
    const config = normalizeKnowledgeBaseConfig({
      name: "host-store-base",
      provider: "qdrant",
      chunking: { size: 24, overlap: 0 },
    });

    const ingest = await service.ingestDocument(config, {
      id: "doc-host",
      text: "alpha beta gamma delta epsilon zeta",
    });

    expect(factoryCalls).toEqual([config.indexName]);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].indexName).toBe(config.indexName);
    expect(upserts[0].vectors).toHaveLength(ingest.chunkIds.length);
    expect(upserts[0].vectors.map((vector) => vector.id)).toEqual(
      ingest.chunkIds
    );

    const results = await service.search(config, "alpha");
    expect(queries).toHaveLength(1);
    expect(queries[0].indexName).toBe(config.indexName);
    expect(Array.isArray(queries[0].vector)).toBe(true);
    expect(queries[0].vector.length).toBeGreaterThan(0);
    expect(results).toEqual(matches);
  });
});
