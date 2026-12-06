/**
 * @module integrations/knowledge/embedding
 * @summary Offline embedding baseline for the knowledge lifecycle (P2-03).
 * @description A deterministic, dependency-free {@link KnowledgeEmbedder}. It is
 * not a semantic model: it maps word and character-ngram features into a fixed
 * bucket space and L2-normalizes the result, so the document → chunk → embed →
 * store → search lifecycle runs offline and reproducibly (the "stubbed vector
 * store" acceptance path). A host binds a real inference embedder for production.
 */
import { KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION } from "./config";
import type { KnowledgeEmbedder } from "./types";

/** 32-bit FNV-1a hash of a string. */
function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Adds one feature to a vector bucket with a deterministic sign.
 *
 * @param vector - The target vector (mutated).
 * @param feature - The feature string.
 * @param weight - The feature weight.
 */
function addFeature(vector: number[], feature: string, weight: number): void {
  const hash = fnv1a(feature);
  const index = hash % vector.length;
  const sign = (hash & 0x80000000) === 0 ? 1 : -1;
  vector[index] += sign * weight;
}

/** L2-normalizes a vector in place, leaving an all-zero vector unchanged. */
function normalize(vector: number[]): void {
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (norm === 0) return;
  const scale = 1 / Math.sqrt(norm);
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] *= scale;
  }
}

/**
 * A deterministic hashing embedder. Word unigrams and character trigrams are
 * hashed into `dimension` buckets and L2-normalized.
 */
export class HashingKnowledgeEmbedder implements KnowledgeEmbedder {
  /** The vector dimension this embedder produces. */
  readonly dimension: number;

  /**
   * @param dimension - The output dimension (defaults to
   *   {@link KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION}).
   */
  constructor(dimension: number = KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION) {
    this.dimension =
      Number.isInteger(dimension) && dimension > 0
        ? dimension
        : KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION;
  }

  /**
   * Embeds each text into a fixed-dimension, L2-normalized vector.
   *
   * @param texts - The texts to embed.
   * @returns One vector per input text, in order.
   */
  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  /** Embeds one text. */
  private embedOne(text: string): number[] {
    const vector = new Array<number>(this.dimension).fill(0);
    const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    for (const token of tokens) {
      addFeature(vector, token, 1);
      const padded = `#${token}#`;
      for (let index = 0; index + 3 <= padded.length; index += 1) {
        addFeature(vector, padded.slice(index, index + 3), 0.5);
      }
    }
    normalize(vector);
    return vector;
  }
}

/**
 * Builds the default offline embedder for a configuration dimension.
 *
 * @param dimension - The desired dimension.
 * @returns The hashing embedder.
 */
export function defaultKnowledgeEmbedder(
  dimension?: number
): HashingKnowledgeEmbedder {
  return new HashingKnowledgeEmbedder(dimension);
}
