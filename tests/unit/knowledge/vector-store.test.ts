/**
 * @module integrations/tests/unit/knowledge/vector-store
 * @summary Unit coverage for the P2-03 in-memory vector store and similarity.
 */
import { describe, it, expect } from "@jest/globals";
import {
  InMemoryKnowledgeVectorStore,
  knowledgeSimilarity,
  type KnowledgeVector,
} from "../../../src/knowledge";

function vector(
  id: string,
  values: number[],
  metadata?: Record<string, unknown>
): KnowledgeVector {
  return { id, vector: values, ...(metadata ? { metadata } : {}) };
}

describe("knowledgeSimilarity (P2-03)", () => {
  it("computes cosine similarity", () => {
    expect(knowledgeSimilarity("cosine", [1, 0], [1, 0])).toBeCloseTo(1);
    expect(knowledgeSimilarity("cosine", [1, 0], [0, 1])).toBeCloseTo(0);
  });

  it("computes the dot product", () => {
    expect(knowledgeSimilarity("dotproduct", [1, 2], [3, 4])).toBe(11);
  });

  it("returns negated euclidean distance so higher is closer", () => {
    expect(knowledgeSimilarity("euclidean", [0, 0], [3, 4])).toBeCloseTo(-5);
  });
});

describe("InMemoryKnowledgeVectorStore (P2-03)", () => {
  it("orders cosine matches best-first", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert(
      "cos",
      [vector("a", [1, 0]), vector("b", [0.8, 0.6]), vector("c", [0, 1])],
      { metric: "cosine" }
    );
    const matches = await store.query("cos", [1, 0]);
    expect(matches.map((match) => match.id)).toEqual(["a", "b", "c"]);
    expect(matches[0].score).toBeGreaterThanOrEqual(matches[1].score);
    expect(matches[1].score).toBeGreaterThanOrEqual(matches[2].score);
  });

  it("orders dot-product matches best-first", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert(
      "dot",
      [vector("a", [5, 0]), vector("b", [1, 1]), vector("c", [0, 9])],
      { metric: "dotproduct" }
    );
    const matches = await store.query("dot", [1, 0]);
    expect(matches.map((match) => match.id)).toEqual(["a", "b", "c"]);
  });

  it("orders euclidean matches closest-first", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert(
      "euclid",
      [vector("a", [1, 0]), vector("b", [3, 0]), vector("c", [0, 2])],
      { metric: "euclidean" }
    );
    const matches = await store.query("euclid", [0, 0]);
    expect(matches.map((match) => match.id)).toEqual(["a", "c", "b"]);
    for (const match of matches) {
      expect(match.score).toBeLessThanOrEqual(0);
    }
  });

  it("honors topK", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert("topk", [
      vector("a", [1, 0]),
      vector("b", [0.9, 0.1]),
      vector("c", [0.5, 0.5]),
      vector("d", [0.1, 0.9]),
      vector("e", [0, 1]),
    ]);
    const matches = await store.query("topk", [1, 0], { topK: 2 });
    expect(matches).toHaveLength(2);
    expect(matches.map((match) => match.id)).toEqual(["a", "b"]);
  });

  it("applies a shallow metadata filter and projects match fields", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert("filtered", [
      vector("a", [1, 0], {
        tag: "keep",
        text: "alpha body",
        documentId: "doc-a",
        chunkId: "a",
      }),
      vector("b", [1, 0], {
        tag: "drop",
        text: "beta body",
        documentId: "doc-b",
        chunkId: "b",
      }),
    ]);
    const matches = await store.query("filtered", [1, 0], {
      filter: { tag: "keep" },
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      id: "a",
      text: "alpha body",
      documentId: "doc-a",
      chunkId: "a",
      metadata: { tag: "keep", text: "alpha body", documentId: "doc-a", chunkId: "a" },
    });
  });

  it("deletes vectors by id", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert("deletable", [
      vector("a", [1, 0]),
      vector("b", [0, 1]),
    ]);
    await store.delete("deletable", ["a"]);
    const matches = await store.query("deletable", [1, 0]);
    expect(matches.map((match) => match.id)).toEqual(["b"]);
  });

  it("deletes a whole index", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    await store.upsert("dropped", [vector("a", [1, 0])]);
    await store.deleteIndex("dropped");
    expect(await store.query("dropped", [1, 0])).toEqual([]);
  });

  it("returns [] for an unknown index", async () => {
    const store = new InMemoryKnowledgeVectorStore();
    expect(await store.query("missing", [1, 0])).toEqual([]);
  });
});
