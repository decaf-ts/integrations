/**
 * @module integrations/knowledge/service
 * @summary Knowledge-base lifecycle service: document → chunk → embed → store (P2-03).
 * @description Owns the reusable provider-agnostic knowledge lifecycle and the
 * persistence of knowledge bases, documents, and chunks. A node (or a host
 * service) supplies the configuration; this service chunks each document,
 * embeds the chunks through a {@link KnowledgeEmbedder}, stores them in a
 * {@link KnowledgeVectorStore}, and searches them back. The built-in in-memory
 * store and hashing embedder run the whole lifecycle offline; a host binds live
 * implementations through the service options or the vector-store registry.
 *
 * Persistence is optional. Without an adapter the service still runs the full
 * lifecycle (the config-only / offline path); with one it also stores the base,
 * document, and chunk rows. The live store/embedder is never persisted.
 */
import { randomUUID } from "node:crypto";
import { Condition } from "@decaf-ts/core";
import { OrderDirection } from "@decaf-ts/core";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { chunkKnowledgeText } from "./chunking";
import {
  normalizeKnowledgeBaseConfig,
  normalizeKnowledgeChunking,
} from "./config";
import { defaultKnowledgeEmbedder } from "./embedding";
import {
  KnowledgeAccessError,
  KnowledgeValidationError,
} from "./errors";
import {
  KnowledgeBaseModel,
  KnowledgeChunkModel,
  KnowledgeDocumentModel,
  knowledgeBaseConfigFromModel,
  knowledgeBaseModelFromConfig,
  knowledgeChunkFromModel,
  knowledgeChunkModelFromChunk,
} from "./models";
import {
  createKnowledgeBaseRepository,
  createKnowledgeChunkRepository,
  createKnowledgeDocumentRepository,
  type KnowledgeAdapter,
  type KnowledgeBaseRepository,
  type KnowledgeChunkRepository,
  type KnowledgeDocumentRepository,
} from "./repository";
import type {
  KnowledgeBaseConfig,
  KnowledgeChunk,
  KnowledgeDocumentInput,
  KnowledgeEmbedder,
  KnowledgeIngestResult,
  KnowledgeMatch,
  KnowledgeScope,
  KnowledgeSearchOptions,
  KnowledgeVectorStore,
} from "./types";
import {
  defaultKnowledgeVectorStoreRegistry,
  type KnowledgeVectorStoreRegistry,
} from "./vector-store";

/** Options accepted by {@link KnowledgeService}. */
export interface KnowledgeServiceOptions {
  /** An adapter used to create repositories when none are supplied. */
  adapter?: KnowledgeAdapter;
  /** A ready base repository (caller-owned). */
  baseRepository?: KnowledgeBaseRepository;
  /** A ready document repository (caller-owned). */
  documentRepository?: KnowledgeDocumentRepository;
  /** A ready chunk repository (caller-owned). */
  chunkRepository?: KnowledgeChunkRepository;
  /** A fixed live vector store (overrides provider resolution). */
  vectorStore?: KnowledgeVectorStore;
  /** A fixed live embedder (overrides the default hashing embedder). */
  embedder?: KnowledgeEmbedder;
  /** The registry used to resolve a live vector store per provider. */
  vectorStoreRegistry?: KnowledgeVectorStoreRegistry;
  /** A factory building the embedder for a configuration. */
  embedderFactory?: (config: KnowledgeBaseConfig) => KnowledgeEmbedder;
}

/** Whether a persisted row is visible in a caller's read scope. */
function canReadRow(
  row: { owner?: string | null; namespace?: string | null } | null | undefined,
  scope?: KnowledgeScope | null
): boolean {
  const owner = row?.owner ?? null;
  if (owner && owner !== (scope?.owner ?? null)) return false;
  const namespace = row?.namespace ?? null;
  if (namespace && namespace !== (scope?.namespace ?? null)) return false;
  return true;
}

/** Requires strict owner/namespace ownership for a write. */
function assertWriteRow(
  row: { owner?: string | null; namespace?: string | null },
  scope: KnowledgeScope | null | undefined,
  kind: string,
  id: string
): void {
  const owner = row.owner ?? null;
  const namespace = row.namespace ?? null;
  if (owner !== (scope?.owner ?? null) || namespace !== (scope?.namespace ?? null)) {
    throw new KnowledgeAccessError(
      `Knowledge ${kind} '${id}' is not writable in this scope`
    );
  }
}

/**
 * Provider-agnostic knowledge-base lifecycle service.
 */
export class KnowledgeService {
  private readonly baseRepository?: KnowledgeBaseRepository;
  private readonly documentRepository?: KnowledgeDocumentRepository;
  private readonly chunkRepository?: KnowledgeChunkRepository;
  private readonly vectorStore?: KnowledgeVectorStore;
  private readonly embedder?: KnowledgeEmbedder;
  private readonly vectorStoreRegistry: KnowledgeVectorStoreRegistry;
  private readonly embedderFactory: (
    config: KnowledgeBaseConfig
  ) => KnowledgeEmbedder;
  /**
   * In-process index of the chunk ids produced per document. It makes
   * `deleteDocument` and re-ingest cleanup work for the offline in-memory path
   * (where there are no persisted chunk rows to query). Persisted bases keep
   * the durable chunk rows as the source of truth and this map is only a cache.
   */
  private readonly documentChunkIndex = new Map<string, string[]>();
  /**
   * Resolved live stores, keyed by provider + index. Caching is required so an
   * ingest and a later search inside one service instance share the same store
   * (the in-memory baseline would otherwise resolve to a fresh empty store on
   * every call). A host factory is therefore invoked once per provider/index for
   * the lifetime of the service.
   */
  private readonly resolvedStores = new Map<string, KnowledgeVectorStore>();

  /**
   * Builds the service over a repository/adapter set and optional live
   * store/embedder overrides.
   *
   * @param options - The repositories/adapter and live provider overrides.
   */
  constructor(options: KnowledgeServiceOptions = {}) {
    this.baseRepository =
      options.baseRepository ??
      (options.adapter
        ? createKnowledgeBaseRepository(options.adapter)
        : undefined);
    this.documentRepository =
      options.documentRepository ??
      (options.adapter
        ? createKnowledgeDocumentRepository(options.adapter)
        : undefined);
    this.chunkRepository =
      options.chunkRepository ??
      (options.adapter ? createKnowledgeChunkRepository(options.adapter) : undefined);
    this.vectorStore = options.vectorStore;
    this.embedder = options.embedder;
    this.vectorStoreRegistry =
      options.vectorStoreRegistry ?? defaultKnowledgeVectorStoreRegistry;
    this.embedderFactory =
      options.embedderFactory ??
      ((config: KnowledgeBaseConfig) =>
        defaultKnowledgeEmbedder(
          config.dimension ?? config.embedding?.dimension
        ));
  }

  /** Whether the service has a persistence backend configured. */
  get hasPersistence(): boolean {
    return this.baseRepository !== undefined;
  }

  /** Requires the base repository, failing closed when unconfigured. */
  private requireBaseRepository(): KnowledgeBaseRepository {
    if (!this.baseRepository) {
      throw new KnowledgeValidationError(
        "Knowledge persistence requires a base repository or an adapter"
      );
    }
    return this.baseRepository;
  }

  /** Resolves (and caches) the live vector store for a configuration. */
  private async vectorStoreFor(
    config: KnowledgeBaseConfig
  ): Promise<KnowledgeVectorStore> {
    if (this.vectorStore) return this.vectorStore;
    const key = `${config.provider}:${config.indexName ?? ""}`;
    const cached = this.resolvedStores.get(key);
    if (cached) return cached;
    const resolved = await this.vectorStoreRegistry.resolve(config);
    this.resolvedStores.set(key, resolved);
    return resolved;
  }

  /** Resolves the live embedder for a configuration. */
  private embedderFor(config: KnowledgeBaseConfig): KnowledgeEmbedder {
    return this.embedder ?? this.embedderFactory(config);
  }

  /** Reads a base row, resolving a genuine absence to `null`. */
  private async readExisting(id: string): Promise<KnowledgeBaseModel | null> {
    try {
      return (await this.requireBaseRepository().read(
        id
      )) as KnowledgeBaseModel;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  /**
   * Resolves a configuration or persisted base reference into a normalized
   * configuration. A string id (or a configuration carrying an `id` when
   * persistence is configured) loads the persisted row; the stored
   * configuration is authoritative for a persisted base.
   *
   * @param input - A configuration or a persisted base id.
   * @param scope - The caller's tenancy scope.
   * @returns The normalized configuration.
   * @throws {KnowledgeNotFoundError} when a referenced base does not exist.
   */
  async resolveKnowledgeBase(
    input: KnowledgeBaseConfig | string,
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseConfig> {
    if (typeof input === "string") {
      return this.getKnowledgeBaseConfig(input, scope);
    }
    const normalized = normalizeKnowledgeBaseConfig(input);
    if (normalized.id && this.hasPersistence) {
      const stored = await this.readExisting(normalized.id);
      if (!stored) {
        throw new KnowledgeValidationError(
          `Knowledge base '${normalized.id}' does not exist`
        );
      }
      if (!canReadRow(stored, scope)) {
        throw new KnowledgeAccessError(
          `Knowledge base '${normalized.id}' is not accessible in this scope`
        );
      }
      return normalizeKnowledgeBaseConfig(knowledgeBaseConfigFromModel(stored));
    }
    return normalized;
  }

  /**
   * Creates a persisted knowledge base, stamping the caller's owner/namespace.
   *
   * @param input - The authored configuration.
   * @param scope - The caller's tenancy scope.
   * @returns The persisted row.
   */
  async createKnowledgeBase(
    input: KnowledgeBaseConfig,
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseModel> {
    const repository = this.requireBaseRepository();
    const normalized = normalizeKnowledgeBaseConfig(input);
    const id = normalized.id ?? randomUUID();
    if (normalized.id) {
      const existing = await this.readExisting(normalized.id);
      if (existing) {
        assertWriteRow(existing, scope, "base", normalized.id);
      }
    }
    const now = new Date();
    const model = knowledgeBaseModelFromConfig({ ...normalized, id });
    if (scope?.owner) model.owner = scope.owner;
    if (scope?.namespace) model.namespace = scope.namespace;
    model.createdAt = now;
    model.updatedAt = now;
    return (await repository.create(model)) as KnowledgeBaseModel;
  }

  /**
   * Reads a persisted knowledge base by id, enforcing read scope.
   *
   * @param id - The knowledge-base id.
   * @param scope - The caller's tenancy scope.
   * @returns The persisted row.
   */
  async getKnowledgeBase(
    id: string,
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseModel> {
    const model = (await this.requireBaseRepository().read(
      id
    )) as KnowledgeBaseModel;
    if (!canReadRow(model, scope)) {
      throw new KnowledgeAccessError(
        `Knowledge base '${id}' is not accessible in this scope`
      );
    }
    return model;
  }

  /**
   * Reads a persisted knowledge-base configuration by id.
   *
   * @param id - The knowledge-base id.
   * @param scope - The caller's tenancy scope.
   * @returns The normalized configuration.
   */
  async getKnowledgeBaseConfig(
    id: string,
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseConfig> {
    return normalizeKnowledgeBaseConfig(
      knowledgeBaseConfigFromModel(await this.getKnowledgeBase(id, scope))
    );
  }

  /**
   * Lists the persisted knowledge bases visible in the caller's scope.
   *
   * @param scope - The caller's tenancy scope.
   * @returns The visible rows, ordered by name.
   */
  async listKnowledgeBases(
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseModel[]> {
    const models = (await this.requireBaseRepository()
      .select()
      .orderBy("name", OrderDirection.ASC)
      .execute()) as KnowledgeBaseModel[];
    return models.filter((model) => canReadRow(model, scope));
  }

  /**
   * Applies a partial update to a persisted knowledge base.
   *
   * @param id - The knowledge-base id.
   * @param patch - The fields to update.
   * @param scope - The caller's tenancy scope.
   * @returns The updated row.
   */
  async updateKnowledgeBase(
    id: string,
    patch: Partial<KnowledgeBaseConfig>,
    scope?: KnowledgeScope
  ): Promise<KnowledgeBaseModel> {
    const repository = this.requireBaseRepository();
    const existing = await this.getKnowledgeBase(id, scope);
    assertWriteRow(existing, scope, "base", id);
    const merged = normalizeKnowledgeBaseConfig({
      ...knowledgeBaseConfigFromModel(existing),
      ...patch,
      id,
    });
    existing.name = merged.name;
    existing.description = merged.description;
    existing.provider = merged.provider;
    existing.indexName = merged.indexName as string;
    existing.dimension = merged.dimension;
    existing.metric = merged.metric;
    existing.chunking = merged.chunking
      ? ({ ...merged.chunking } as Record<string, unknown>)
      : undefined;
    existing.embedding = merged.embedding
      ? ({ ...merged.embedding } as Record<string, unknown>)
      : undefined;
    existing.topK = merged.topK;
    existing.metadata = merged.metadata
      ? ({ ...merged.metadata } as Record<string, unknown>)
      : undefined;
    existing.updatedAt = new Date();
    return (await repository.update(existing)) as KnowledgeBaseModel;
  }

  /**
   * Deletes a persisted knowledge base, its document/chunk rows, and its vector
   * index.
   *
   * @param id - The knowledge-base id.
   * @param scope - The caller's tenancy scope.
   */
  async deleteKnowledgeBase(id: string, scope?: KnowledgeScope): Promise<void> {
    const repository = this.requireBaseRepository();
    const existing = await this.getKnowledgeBase(id, scope);
    assertWriteRow(existing, scope, "base", id);
    const config = knowledgeBaseConfigFromModel(existing);
    if (this.chunkRepository) {
      const chunks = (await this.chunkRepository
        .select()
        .where(Condition.attr<KnowledgeChunkModel>("knowledgeBaseId").eq(id))
        .execute()) as KnowledgeChunkModel[];
      for (const chunk of chunks) {
        await this.chunkRepository.delete(chunk.id);
      }
    }
    if (this.documentRepository) {
      const documents = (await this.documentRepository
        .select()
        .where(
          Condition.attr<KnowledgeDocumentModel>("knowledgeBaseId").eq(id)
        )
        .execute()) as KnowledgeDocumentModel[];
      for (const document of documents) {
        await this.documentRepository.delete(document.id);
      }
    }
    const store = await this.vectorStoreFor(config);
    await store.deleteIndex?.(config.indexName as string);
    await repository.delete(id);
  }

  /**
   * Runs the full document → chunk → embed → store lifecycle for one document.
   *
   * @param input - A resolved configuration or a persisted base id.
   * @param document - The document to ingest.
   * @param scope - The caller's tenancy scope.
   * @returns The document id, chunk ids, and chunks.
   * @throws {KnowledgeValidationError} when the document text is empty or a
   *   persisted document is ingested without a persisted base id.
   */
  async ingestDocument(
    input: KnowledgeBaseConfig | string,
    document: KnowledgeDocumentInput,
    scope?: KnowledgeScope
  ): Promise<KnowledgeIngestResult> {
    const config = await this.resolveKnowledgeBase(input, scope);
    const text = typeof document.text === "string" ? document.text : "";
    if (text.trim() === "") {
      throw new KnowledgeValidationError(
        "Knowledge document requires non-empty text"
      );
    }
    const documentId = document.id?.trim() || randomUUID();
    const documentMetadata = document.metadata
      ? { ...document.metadata }
      : undefined;
    const chunking = normalizeKnowledgeChunking(config.chunking);
    const texts = chunkKnowledgeText(text, chunking);
    const chunks: KnowledgeChunk[] = texts.map((chunkText, position) => {
      const chunkId = `${documentId}:${position}`;
      return {
        id: chunkId,
        documentId,
        index: position,
        text: chunkText,
        metadata: {
          ...(documentMetadata ?? {}),
          documentId,
          chunkId,
          index: position,
          text: chunkText,
        },
      };
    });
    if (chunks.length === 0) {
      throw new KnowledgeValidationError(
        `Knowledge document '${documentId}' produced no chunks`
      );
    }
    const previousChunkIds = await this.deletePersistedRecords(
      config,
      documentId
    );
    const embedder = this.embedderFor(config);
    const embeddings = await embedder.embed(chunks.map((chunk) => chunk.text));
    const store = await this.vectorStoreFor(config);
    if (previousChunkIds.length) {
      await store.delete(config.indexName as string, previousChunkIds);
    }
    const chunkIds = await store.upsert(
      config.indexName as string,
      chunks.map((chunk, position) => ({
        id: chunk.id,
        vector: embeddings[position],
        metadata: chunk.metadata,
      })),
      {
        ...(config.dimension !== undefined
          ? { dimension: config.dimension }
          : embeddings[0]
            ? { dimension: embeddings[0].length }
            : {}),
        ...(config.metric ? { metric: config.metric } : {}),
      }
    );
    this.documentChunkIndex.set(
      this.documentIndexKey(config, documentId),
      [...chunkIds]
    );
    if (this.documentRepository && this.chunkRepository) {
      if (!config.id) {
        throw new KnowledgeValidationError(
          "Persisting an ingested document requires a persisted knowledge-base id"
        );
      }
      const now = new Date();
      await this.documentRepository.create(
        new KnowledgeDocumentModel({
          id: documentId,
          knowledgeBaseId: config.id,
          text,
          ...(documentMetadata ? { metadata: documentMetadata } : {}),
          ...(scope?.owner ? { owner: scope.owner } : {}),
          ...(scope?.namespace ? { namespace: scope.namespace } : {}),
          createdAt: now,
          updatedAt: now,
        })
      );
      for (const chunk of chunks) {
        await this.chunkRepository.create(
          knowledgeChunkModelFromChunk(chunk, config.id)
        );
      }
    }
    return { documentId, chunkIds, chunks };
  }

  /**
   * Embeds a query and searches the knowledge base's vector index.
   *
   * @param input - A resolved configuration or a persisted base id.
   * @param query - The query text.
   * @param options - Optional top-k and metadata filter.
   * @param scope - The caller's tenancy scope.
   * @returns Best-first matches.
   */
  async search(
    input: KnowledgeBaseConfig | string,
    query: string,
    options?: KnowledgeSearchOptions,
    scope?: KnowledgeScope
  ): Promise<KnowledgeMatch[]> {
    const config = await this.resolveKnowledgeBase(input, scope);
    if (typeof query !== "string" || query.trim() === "") {
      throw new KnowledgeValidationError(
        "Knowledge search requires non-empty query text"
      );
    }
    const embedder = this.embedderFor(config);
    const [vector] = await embedder.embed([query]);
    const store = await this.vectorStoreFor(config);
    return store.query(config.indexName as string, vector, {
      topK: options?.topK ?? config.topK,
      ...(options?.filter ? { filter: options.filter } : {}),
    });
  }

  /**
   * Deletes a document's chunks and vectors.
   *
   * @param input - A resolved configuration or a persisted base id.
   * @param documentId - The document id.
   * @param scope - The caller's tenancy scope.
   * @returns The deleted chunk ids.
   */
  async deleteDocument(
    input: KnowledgeBaseConfig | string,
    documentId: string,
    scope?: KnowledgeScope
  ): Promise<{ documentId: string; deletedChunkIds: string[] }> {
    const config = await this.resolveKnowledgeBase(input, scope);
    const chunkIds = await this.deletePersistedRecords(config, documentId);
    if (chunkIds.length) {
      const store = await this.vectorStoreFor(config);
      await store.delete(config.indexName as string, chunkIds);
    }
    return { documentId, deletedChunkIds: chunkIds };
  }

  /**
   * Deletes a document's persisted chunk/document rows and forgets its in-process
   * chunk index, returning the chunk ids so the caller can remove their vectors.
   * The in-process index makes this work for the offline in-memory path too.
   */
  private async deletePersistedRecords(
    config: KnowledgeBaseConfig,
    documentId: string
  ): Promise<string[]> {
    const key = this.documentIndexKey(config, documentId);
    const chunkIds = new Set<string>(this.documentChunkIndex.get(key) ?? []);
    this.documentChunkIndex.delete(key);
    if (this.chunkRepository && config.id) {
      const chunks = (await this.chunkRepository
        .select()
        .where(Condition.attr<KnowledgeChunkModel>("documentId").eq(documentId))
        .execute()) as KnowledgeChunkModel[];
      for (const chunk of chunks) {
        chunkIds.add(chunk.id);
        await this.chunkRepository.delete(chunk.id);
      }
    }
    if (this.documentRepository && config.id) {
      try {
        await this.documentRepository.delete(documentId);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    return Array.from(chunkIds);
  }

  /** Stable key for the in-process document → chunk-id index. */
  private documentIndexKey(
    config: KnowledgeBaseConfig,
    documentId: string
  ): string {
    return `${config.indexName ?? ""}:${documentId}`;
  }

  /**
   * Lists a persisted base's chunk rows, ordered by document and position.
   *
   * @param knowledgeBaseId - The knowledge-base id.
   * @returns The chunk rows.
   */
  async listChunks(knowledgeBaseId: string): Promise<KnowledgeChunk[]> {
    if (!this.chunkRepository) return [];
    const rows = (await this.chunkRepository
      .select()
      .where(
        Condition.attr<KnowledgeChunkModel>("knowledgeBaseId").eq(
          knowledgeBaseId
        )
      )
      .execute()) as KnowledgeChunkModel[];
    return rows
      .map((row) => knowledgeChunkFromModel(row))
      .sort(
        (left, right) =>
          left.documentId.localeCompare(right.documentId) ||
          left.index - right.index
      );
  }
}
