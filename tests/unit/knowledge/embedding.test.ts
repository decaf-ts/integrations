/**
 * @module integrations/tests/unit/knowledge/embedding
 * @summary Unit coverage for the P2-03 offline hashing embedder.
 */
import { describe, it, expect } from "@jest/globals";
import {
  HashingKnowledgeEmbedder,
  defaultKnowledgeEmbedder,
  KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION,
} from "../../../src/knowledge";

function l2Norm(vector: readonly number[]): number {
  return Math.sqrt(vector.reduce((total, value) => total + value * value, 0));
}

describe("HashingKnowledgeEmbedder (P2-03)", () => {
  it("defaults to the canonical dimension", () => {
    expect(defaultKnowledgeEmbedder().dimension).toBe(
      KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION
    );
    expect(new HashingKnowledgeEmbedder().dimension).toBe(
      KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION
    );
  });

  it("honors a configured dimension", async () => {
    const embedder = new HashingKnowledgeEmbedder(32);
    const [vector] = await embedder.embed(["hello world"]);
    expect(vector).toHaveLength(32);
    expect(embedder.dimension).toBe(32);
  });

  it("is deterministic: the same text yields the same vector", async () => {
    const embedder = new HashingKnowledgeEmbedder(24);
    const [first] = await embedder.embed(["deterministic text"]);
    const [second] = await embedder.embed(["deterministic text"]);
    expect(second).toEqual(first);
  });

  it("produces different vectors for different text", async () => {
    const embedder = new HashingKnowledgeEmbedder(32);
    const [first, second] = await embedder.embed(["alpha beta", "gamma delta"]);
    expect(second).not.toEqual(first);
  });

  it("L2-normalizes non-empty vectors to unit length", async () => {
    const embedder = new HashingKnowledgeEmbedder(32);
    const [vector] = await embedder.embed(["normalize me please"]);
    expect(l2Norm(vector)).toBeCloseTo(1, 10);
  });

  it("leaves an empty-text vector as all zeros", async () => {
    const embedder = new HashingKnowledgeEmbedder(16);
    const [vector] = await embedder.embed([""]);
    expect(vector).toHaveLength(16);
    expect(vector.every((value) => value === 0)).toBe(true);
  });

  it("embeds a batch in input order", async () => {
    const embedder = new HashingKnowledgeEmbedder(16);
    const [single] = await embedder.embed(["alpha"]);
    const [firstInBatch] = await embedder.embed(["alpha", "beta"]);
    expect(firstInBatch).toEqual(single);
  });
});
