/**
 * @module integrations/knowledge/vector-store
 * @summary Vector-store baseline and provider registry for knowledge (P2-03).
 * @description Ships a complete, offline in-memory {@link KnowledgeVectorStore}
 * (the stubbed/live-offline path used by tests and the config-only fallback) and
 * a {@link KnowledgeVectorStoreRegistry} through which a host binds a live
 * backend. The resolver never fabricates a live store: an unbound provider fails
 * closed with {@link KnowledgeProviderError}.
 */
import { KnowledgeProviderError } from "./errors";
import type {
  KnowledgeBaseConfig,
  KnowledgeMatch,
  KnowledgeMetric,
  KnowledgeSearchOptions,
  KnowledgeVector,
  KnowledgeVectorStore,
} from "./types";

/** The default number of matches an in-memory query returns. */
export const KNOWLEDGE_DEFAULT_MATCH_COUNT = 5;

/** One stored vector and its metadata. */
interface StoredVector {
  vector: number[];
  metadata?: Record<string, unknown>;
}

/** One in-memory index. */
interface InMemoryIndex {
  metric: KnowledgeMetric;
  vectors: Map<string, StoredVector>;
}

/** Dot product of two equal-length vectors (the shorter length bounds the loop). */
function dot(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let total = 0;
  for (let index = 0; index < length; index += 1) {
    total += left[index] * right[index];
  }
  return total;
}

/** Euclidean distance between two vectors. */
function euclidean(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let total = 0;
  for (let index = 0; index < length; index += 1) {
    const delta = left[index] - right[index];
    total += delta * delta;
  }
  return Math.sqrt(total);
}

/**
 * Scores a stored vector against a query for one metric. Higher is always
 * closer: `cosine` and `dotproduct` increase with similarity, and `euclidean`
 * is negated distance.
 *
 * @param metric - The index metric.
 * @param query - The query vector.
 * @param stored - The stored vector.
 * @returns The similarity score.
 */
export function knowledgeSimilarity(
  metric: KnowledgeMetric,
  query: readonly number[],
  stored: readonly number[]
): number {
  if (metric === "dotproduct") return dot(query, stored);
  if (metric === "euclidean") return -euclidean(query, stored);
  const denominator =
    Math.sqrt(dot(query, query)) * Math.sqrt(dot(stored, stored));
  return denominator === 0 ? 0 : dot(query, stored) / denominator;
}

/** Whether a stored metadata record satisfies a shallow equality filter. */
function matchesFilter(
  metadata: Record<string, unknown> | undefined,
  filter: Record<string, unknown> | undefined
): boolean {
  if (!filter) return true;
  const source = metadata ?? {};
  return Object.entries(filter).every(
    ([key, value]) => source[key] === value
  );
}

/**
 * A complete in-memory vector store: no external service, deterministic
 * similarity, and per-index metric. Used as the offline baseline and by the
 * service's config-only fallback.
 */
export class InMemoryKnowledgeVectorStore implements KnowledgeVectorStore {
  private readonly indexes = new Map<string, InMemoryIndex>();

  /** Returns (creating when absent) one index. */
  private indexOf(indexName: string, metric: KnowledgeMetric): InMemoryIndex {
    let index = this.indexes.get(indexName);
    if (!index) {
      index = { metric, vectors: new Map() };
      this.indexes.set(indexName, index);
    }
    return index;
  }

  /**
   * Inserts or replaces vectors in one index.
   *
   * @param indexName - The index name.
   * @param vectors - The vectors to upsert.
   * @param options - Optional index shape.
   * @returns The upserted ids.
   */
  async upsert(
    indexName: string,
    vectors: readonly KnowledgeVector[],
    options?: { dimension?: number; metric?: KnowledgeMetric }
  ): Promise<string[]> {
    const index = this.indexOf(indexName, options?.metric ?? "cosine");
    if (options?.metric) index.metric = options.metric;
    for (const entry of vectors) {
      index.vectors.set(entry.id, {
        vector: [...entry.vector],
        metadata: entry.metadata ? { ...entry.metadata } : undefined,
      });
    }
    return vectors.map((entry) => entry.id);
  }

  /**
   * Queries one index by vector similarity.
   *
   * @param indexName - The index name.
   * @param vector - The query vector.
   * @param options - Optional top-k and metadata filter.
   * @returns Best-first matches.
   */
  async query(
    indexName: string,
    vector: readonly number[],
    options?: KnowledgeSearchOptions
  ): Promise<KnowledgeMatch[]> {
    const index = this.indexes.get(indexName);
    if (!index) return [];
    const matches: KnowledgeMatch[] = [];
    for (const [id, stored] of index.vectors) {
      if (!matchesFilter(stored.metadata, options?.filter)) continue;
      matches.push({
        id,
        score: knowledgeSimilarity(index.metric, vector, stored.vector),
        ...(typeof stored.metadata?.["text"] === "string"
          ? { text: stored.metadata["text"] as string }
          : {}),
        ...(typeof stored.metadata?.["documentId"] === "string"
          ? { documentId: stored.metadata["documentId"] as string }
          : {}),
        ...(typeof stored.metadata?.["chunkId"] === "string"
          ? { chunkId: stored.metadata["chunkId"] as string }
          : {}),
        metadata: stored.metadata ? { ...stored.metadata } : undefined,
      });
    }
    matches.sort((left, right) => right.score - left.score);
    const topK =
      Number.isInteger(options?.topK) && (options?.topK as number) > 0
        ? (options?.topK as number)
        : KNOWLEDGE_DEFAULT_MATCH_COUNT;
    return matches.slice(0, topK);
  }

  /**
   * Deletes vectors by id.
   *
   * @param indexName - The index name.
   * @param ids - The ids to delete.
   */
  async delete(indexName: string, ids: readonly string[]): Promise<void> {
    const index = this.indexes.get(indexName);
    if (!index) return;
    for (const id of ids) index.vectors.delete(id);
  }

  /**
   * Deletes a whole index.
   *
   * @param indexName - The index name.
   */
  async deleteIndex(indexName: string): Promise<void> {
    this.indexes.delete(indexName);
  }
}

/**
 * A host binding that turns a knowledge-base configuration into a live store.
 */
export type KnowledgeVectorStoreFactory = (
  config: KnowledgeBaseConfig
) =>
  | KnowledgeVectorStore
  | Promise<KnowledgeVectorStore>;

/**
 * Registry of host-bound vector-store implementations, keyed by provider.
 * `memory` always resolves to the built-in store unless a host overrides it.
 */
export class KnowledgeVectorStoreRegistry {
  private readonly factories = new Map<
    string,
    KnowledgeVectorStoreFactory
  >();

  /**
   * Binds a provider to a factory.
   *
   * @param provider - The provider discriminator.
   * @param factory - The factory building the live store.
   * @returns This registry, for chaining.
   */
  register(
    provider: string,
    factory: KnowledgeVectorStoreFactory
  ): KnowledgeVectorStoreRegistry {
    this.factories.set(provider, factory);
    return this;
  }

  /**
   * Whether a provider is bound (the built-in `memory` provider is always
   * available).
   *
   * @param provider - The provider discriminator.
   * @returns `true` when the provider can be resolved.
   */
  has(provider: string): boolean {
    return provider === "memory" || this.factories.has(provider);
  }

  /**
   * Lists the bound providers (always including `memory`).
   *
   * @returns The provider discriminators.
   */
  list(): string[] {
    return Array.from(
      new Set<string>(["memory", ...this.factories.keys()])
    );
  }

  /**
   * Resolves a live store for a knowledge-base configuration.
   *
   * @param config - The knowledge-base configuration.
   * @returns The live vector store.
   * @throws {KnowledgeProviderError} when the provider is unbound.
   */
  async resolve(config: KnowledgeBaseConfig): Promise<KnowledgeVectorStore> {
    const factory = this.factories.get(config.provider);
    if (factory) return factory(config);
    if (config.provider === "memory") {
      return new InMemoryKnowledgeVectorStore();
    }
    throw new KnowledgeProviderError(
      `Knowledge vector provider '${config.provider}' has no bound store; register one on the KnowledgeVectorStoreRegistry or use 'memory'`
    );
  }
}

/** The process-wide default vector-store registry. */
export const defaultKnowledgeVectorStoreRegistry =
  new KnowledgeVectorStoreRegistry();

/**
 * Resolves a live vector store through a registry (the default registry when
 * none is supplied).
 *
 * @param config - The knowledge-base configuration.
 * @param registry - The registry to resolve through.
 * @returns The live vector store.
 */
export function resolveKnowledgeVectorStore(
  config: KnowledgeBaseConfig,
  registry: KnowledgeVectorStoreRegistry = defaultKnowledgeVectorStoreRegistry
): Promise<KnowledgeVectorStore> {
  return registry.resolve(config);
}
