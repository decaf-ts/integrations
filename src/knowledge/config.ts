/**
 * @module integrations/knowledge/config
 * @summary Normalization and projection for knowledge-base configuration (P2-03).
 * @description Turns authored node parameters or a persisted row into one
 * canonical, validated, JSON-safe {@link KnowledgeBaseConfig} and projects it
 * into the descriptor a knowledge node emits. Validation is fail-closed: an
 * unknown provider, an empty name, or an inconsistent chunking window throws a
 * {@link KnowledgeValidationError}.
 */
import { createHash } from "node:crypto";
import { KnowledgeValidationError } from "./errors";
import {
  KNOWLEDGE_METRICS,
  KNOWLEDGE_SPLITTERS,
  KNOWLEDGE_VECTOR_PROVIDERS,
  type KnowledgeBaseConfig,
  type KnowledgeChunkingConfig,
  type KnowledgeEmbeddingConfig,
  type KnowledgeMetric,
  type KnowledgeResourceDescriptor,
  type KnowledgeSplitter,
  type KnowledgeVectorProvider,
} from "./types";

/** The default target chunk size in characters. */
export const KNOWLEDGE_DEFAULT_CHUNK_SIZE = 1000;

/** The default chunk overlap in characters. */
export const KNOWLEDGE_DEFAULT_CHUNK_OVERLAP = 200;

/** The default vector dimension the built-in hashing embedder produces. */
export const KNOWLEDGE_DEFAULT_EMBEDDING_DIMENSION = 64;

/** The default number of search matches. */
export const KNOWLEDGE_DEFAULT_TOP_K = 5;

/** The maximum accepted knowledge-base name length. */
export const KNOWLEDGE_MAX_NAME_LENGTH = 200;

/** Reads a trimmed non-empty string. */
function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

/** Reads a plain object, if it is one. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads a finite positive integer. */
function positiveIntegerOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isFinite(numeric) &&
    Number.isInteger(numeric) &&
    numeric > 0
    ? numeric
    : undefined;
}

/** Reads a finite non-negative integer. */
function nonNegativeIntegerOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isFinite(numeric) &&
    Number.isInteger(numeric) &&
    numeric >= 0
    ? numeric
    : undefined;
}

/**
 * Derives a deterministic, collision-resistant default index name for a
 * knowledge-base name. Distinct names that sanitize to the same slug still get
 * distinct indexes because a short hash of the full name is appended.
 *
 * @param name - The knowledge-base name.
 * @returns The default index name.
 */
export function knowledgeIndexNameFor(name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[._-]+/, "")
      .slice(0, 60) || "knowledge";
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `kb-${slug}-${hash}`;
}

/**
 * Normalizes a chunking configuration, clamping the overlap below the size and
 * defaulting the splitter.
 *
 * @param input - The authored chunking configuration.
 * @returns The normalized chunking configuration.
 * @throws {KnowledgeValidationError} when the size is not a positive integer or
 *   the overlap is not a non-negative integer below the size.
 */
export function normalizeKnowledgeChunking(
  input?: KnowledgeChunkingConfig
): KnowledgeChunkingConfig {
  const size =
    positiveIntegerOf(input?.size) ?? KNOWLEDGE_DEFAULT_CHUNK_SIZE;
  const rawOverlap = nonNegativeIntegerOf(input?.overlap);
  if (rawOverlap !== undefined && rawOverlap >= size) {
    throw new KnowledgeValidationError(
      `Knowledge chunk overlap (${rawOverlap}) must be smaller than the chunk size (${size})`
    );
  }
  // When no overlap is authored, cap the default at a quarter of the chunk so a
  // small chunk size never collapses the stride to one character.
  const defaultOverlap = Math.min(
    KNOWLEDGE_DEFAULT_CHUNK_OVERLAP,
    Math.floor(size / 4)
  );
  const overlap = Math.min(
    rawOverlap ?? defaultOverlap,
    Math.max(0, size - 1)
  );
  const splitter = (input?.splitter ??
    "fixed") as KnowledgeSplitter;
  if (!KNOWLEDGE_SPLITTERS.includes(splitter)) {
    throw new KnowledgeValidationError(
      `Knowledge chunk splitter '${String(splitter)}' is not supported`
    );
  }
  return { size, overlap, splitter };
}

/**
 * Normalizes an embedding configuration.
 *
 * @param input - The authored embedding configuration.
 * @returns The normalized embedding configuration, or `undefined` when absent.
 * @throws {KnowledgeValidationError} when the provider or model id is missing
 *   or the dimension is invalid.
 */
export function normalizeKnowledgeEmbedding(
  input?: KnowledgeEmbeddingConfig | null
): KnowledgeEmbeddingConfig | undefined {
  if (!input) return undefined;
  const provider = textOf(input.provider);
  const modelId = textOf(input.modelId);
  if (!provider) {
    throw new KnowledgeValidationError(
      "Knowledge embedding requires a non-empty provider"
    );
  }
  if (!modelId) {
    throw new KnowledgeValidationError(
      "Knowledge embedding requires a non-empty modelId"
    );
  }
  const dimension = positiveIntegerOf(input.dimension);
  if (input.dimension !== undefined && dimension === undefined) {
    throw new KnowledgeValidationError(
      "Knowledge embedding dimension must be a positive integer"
    );
  }
  if (input.batchSize !== undefined && positiveIntegerOf(input.batchSize) === undefined) {
    throw new KnowledgeValidationError(
      "Knowledge embedding batchSize must be a positive integer"
    );
  }
  const credentialRef = recordOf(input.credentialRef);
  return {
    provider,
    modelId,
    ...(dimension !== undefined ? { dimension } : {}),
    ...(positiveIntegerOf(input.batchSize) !== undefined
      ? { batchSize: positiveIntegerOf(input.batchSize) as number }
      : {}),
    ...(credentialRef ? { credentialRef: { ...credentialRef } } : {}),
  };
}

/**
 * Validates and normalizes a knowledge-base configuration into its canonical
 * JSON-safe form.
 *
 * @param input - The authored configuration.
 * @returns The normalized configuration.
 * @throws {KnowledgeValidationError} when the name, provider, metric, dimension,
 *   chunking, embedding, or top-k is invalid.
 */
export function normalizeKnowledgeBaseConfig(
  input: KnowledgeBaseConfig
): KnowledgeBaseConfig {
  const name = textOf(input.name);
  if (!name) {
    throw new KnowledgeValidationError(
      "Knowledge base requires a non-empty name"
    );
  }
  if (name.length > KNOWLEDGE_MAX_NAME_LENGTH) {
    throw new KnowledgeValidationError(
      `Knowledge base name exceeds ${KNOWLEDGE_MAX_NAME_LENGTH} characters`
    );
  }
  const provider = (input.provider ?? "memory") as KnowledgeVectorProvider;
  if (!KNOWLEDGE_VECTOR_PROVIDERS.includes(provider)) {
    throw new KnowledgeValidationError(
      `Knowledge vector provider '${String(provider)}' is not supported`
    );
  }
  const metric = (input.metric ?? "cosine") as KnowledgeMetric;
  if (!KNOWLEDGE_METRICS.includes(metric)) {
    throw new KnowledgeValidationError(
      `Knowledge metric '${String(metric)}' is not supported`
    );
  }
  const embedding = normalizeKnowledgeEmbedding(input.embedding);
  const declaredDimension = positiveIntegerOf(input.dimension);
  if (input.dimension !== undefined && declaredDimension === undefined) {
    throw new KnowledgeValidationError(
      "Knowledge dimension must be a positive integer"
    );
  }
  const dimension =
    declaredDimension ?? embedding?.dimension ?? undefined;
  const topK = positiveIntegerOf(input.topK) ?? KNOWLEDGE_DEFAULT_TOP_K;
  if (input.topK !== undefined && positiveIntegerOf(input.topK) === undefined) {
    throw new KnowledgeValidationError(
      "Knowledge topK must be a positive integer"
    );
  }
  const id = textOf(input.id);
  const description = textOf(input.description);
  const indexName =
    textOf(input.indexName) ?? knowledgeIndexNameFor(name);
  const metadata = recordOf(input.metadata);
  return {
    ...(id ? { id } : {}),
    name,
    ...(description ? { description } : {}),
    provider,
    indexName,
    ...(dimension !== undefined ? { dimension } : {}),
    metric,
    chunking: normalizeKnowledgeChunking(input.chunking),
    ...(embedding ? { embedding } : {}),
    topK,
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

/**
 * Maps authored node parameters (flat JSON-safe fields or nested config
 * objects) to a knowledge-base configuration. The node id is the default name
 * so an unnamed base is still deterministic.
 *
 * @param parameters - The node's authored parameters.
 * @param nodeId - The knowledge node id, used as the default name.
 * @returns The unnormalized knowledge-base configuration.
 */
export function knowledgeBaseConfigFromParameters(
  parameters: Record<string, unknown> | undefined,
  nodeId: string
): KnowledgeBaseConfig {
  const params = parameters ?? {};
  const name =
    textOf(params["name"]) ??
    textOf(params["knowledgeBaseName"]) ??
    textOf(params["knowledgeName"]) ??
    nodeId;
  const id =
    textOf(params["knowledgeBaseId"]) ??
    textOf(params["knowledge_base_id"]) ??
    textOf(params["id"]);
  const provider = (textOf(params["provider"]) ??
    "memory") as KnowledgeVectorProvider;
  const indexName =
    textOf(params["indexName"]) ?? textOf(params["index_name"]);
  const dimension =
    positiveIntegerOf(params["dimension"]) ??
    positiveIntegerOf(params["embeddingDimension"]);
  const metric = textOf(params["metric"]) as KnowledgeMetric | undefined;
  const topK = positiveIntegerOf(params["topK"]);
  const description =
    textOf(params["description"]) ?? textOf(params["knowledgeDescription"]);
  const chunkingObject = recordOf(params["chunking"]);
  const chunking: KnowledgeChunkingConfig | undefined = chunkingObject
    ? ({
        ...(chunkingObject as unknown as KnowledgeChunkingConfig),
        ...(positiveIntegerOf(params["chunkSize"]) !== undefined
          ? { size: positiveIntegerOf(params["chunkSize"]) as number }
          : {}),
        ...(nonNegativeIntegerOf(params["chunkOverlap"]) !== undefined
          ? { overlap: nonNegativeIntegerOf(params["chunkOverlap"]) as number }
          : {}),
        ...(textOf(params["splitter"])
          ? { splitter: textOf(params["splitter"]) as KnowledgeSplitter }
          : {}),
      } as KnowledgeChunkingConfig)
    : positiveIntegerOf(params["chunkSize"]) !== undefined ||
        nonNegativeIntegerOf(params["chunkOverlap"]) !== undefined ||
        textOf(params["splitter"])
      ? {
          ...(positiveIntegerOf(params["chunkSize"]) !== undefined
            ? { size: positiveIntegerOf(params["chunkSize"]) as number }
            : {}),
          ...(nonNegativeIntegerOf(params["chunkOverlap"]) !== undefined
            ? { overlap: nonNegativeIntegerOf(params["chunkOverlap"]) as number }
            : {}),
          ...(textOf(params["splitter"])
            ? { splitter: textOf(params["splitter"]) as KnowledgeSplitter }
            : {}),
        } as KnowledgeChunkingConfig
      : undefined;
  const embeddingObject = recordOf(params["embedding"]);
  const embeddingProvider =
    textOf(params["embeddingProvider"]) ??
    (embeddingObject ? textOf(embeddingObject["provider"]) : undefined);
  const embeddingModel =
    textOf(params["embeddingModel"]) ??
    textOf(params["embeddingModelId"]) ??
    (embeddingObject ? textOf(embeddingObject["modelId"]) : undefined);
  const embedding: KnowledgeEmbeddingConfig | undefined =
    embeddingObject || embeddingProvider || embeddingModel
      ? ({
          ...(embeddingObject as unknown as KnowledgeEmbeddingConfig),
          ...(embeddingProvider ? { provider: embeddingProvider } : {}),
          ...(embeddingModel ? { modelId: embeddingModel } : {}),
          ...(dimension !== undefined ? { dimension } : {}),
        } as KnowledgeEmbeddingConfig)
      : undefined;
  const metadata = recordOf(params["metadata"]);
  return {
    ...(id ? { id } : {}),
    name,
    ...(description ? { description } : {}),
    provider,
    ...(indexName ? { indexName } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
    ...(metric ? { metric } : {}),
    ...(chunking ? { chunking } : {}),
    ...(embedding ? { embedding } : {}),
    ...(topK !== undefined ? { topK } : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

/**
 * Merges a persisted knowledge-base configuration with inline overrides. Inline
 * fields win; omitted inline fields keep the persisted values.
 *
 * @param base - The persisted configuration.
 * @param overrides - The inline configuration.
 * @returns The merged configuration.
 */
export function mergeKnowledgeBaseConfig(
  base: KnowledgeBaseConfig,
  overrides: Partial<KnowledgeBaseConfig>
): KnowledgeBaseConfig {
  return {
    ...base,
    ...overrides,
    chunking: overrides.chunking ?? base.chunking,
    embedding: overrides.embedding ?? base.embedding,
    metadata: {
      ...(base.metadata ?? {}),
      ...(overrides.metadata ?? {}),
    },
  };
}

/**
 * Projects a normalized knowledge-base configuration into the JSON-safe
 * descriptor a knowledge node emits on its `resource` port.
 *
 * @param config - The normalized configuration.
 * @returns The JSON-safe descriptor.
 */
export function knowledgeResourceDescriptorOf(
  config: KnowledgeBaseConfig
): KnowledgeResourceDescriptor {
  return {
    type: "mastra.knowledge",
    ...(config.id ? { id: config.id } : {}),
    name: config.name,
    ...(config.description ? { description: config.description } : {}),
    provider: config.provider,
    indexName: config.indexName as string,
    ...(config.dimension !== undefined ? { dimension: config.dimension } : {}),
    metric: config.metric ?? "cosine",
    ...(config.chunking ? { chunking: { ...config.chunking } } : {}),
    ...(config.embedding
      ? {
          embedding: {
            provider: config.embedding.provider,
            modelId: config.embedding.modelId,
            ...(config.embedding.dimension !== undefined
              ? { dimension: config.embedding.dimension }
              : {}),
          },
        }
      : {}),
    ...(config.topK !== undefined ? { topK: config.topK } : {}),
    ...(config.metadata ? { metadata: { ...config.metadata } } : {}),
  };
}
