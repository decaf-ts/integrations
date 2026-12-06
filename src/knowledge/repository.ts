/**
 * @module integrations/knowledge/repository
 * @summary Adapter-backed repositories for knowledge rows (P2-03).
 * @description Persists knowledge-base, document, and chunk rows through the
 * configured Decaf adapter. Callers provide the adapter (a `RamAdapter` in tests,
 * a durable adapter in production); these repositories never create one
 * implicitly.
 */
import { Repository, repository } from "@decaf-ts/core";
import type { Adapter } from "@decaf-ts/core";
import { DefaultFlavour } from "@decaf-ts/decoration";
import {
  KnowledgeBaseModel,
  KnowledgeChunkModel,
  KnowledgeDocumentModel,
} from "./models";

/** The adapter shape these repositories accept. */
export type KnowledgeAdapter = Adapter<any, any, any, any>;

/** Repository for {@link KnowledgeBaseModel} rows. */
@repository(KnowledgeBaseModel, DefaultFlavour)
export class KnowledgeBaseRepository extends Repository<
  KnowledgeBaseModel,
  KnowledgeAdapter
> {
  /**
   * @param adapter - The adapter backing knowledge persistence.
   */
  constructor(adapter?: KnowledgeAdapter) {
    super(adapter, KnowledgeBaseModel, true);
  }
}

/** Repository for {@link KnowledgeDocumentModel} rows. */
@repository(KnowledgeDocumentModel, DefaultFlavour)
export class KnowledgeDocumentRepository extends Repository<
  KnowledgeDocumentModel,
  KnowledgeAdapter
> {
  /**
   * @param adapter - The adapter backing knowledge persistence.
   */
  constructor(adapter?: KnowledgeAdapter) {
    super(adapter, KnowledgeDocumentModel, true);
  }
}

/** Repository for {@link KnowledgeChunkModel} rows. */
@repository(KnowledgeChunkModel, DefaultFlavour)
export class KnowledgeChunkRepository extends Repository<
  KnowledgeChunkModel,
  KnowledgeAdapter
> {
  /**
   * @param adapter - The adapter backing knowledge persistence.
   */
  constructor(adapter?: KnowledgeAdapter) {
    super(adapter, KnowledgeChunkModel, true);
  }
}

/**
 * Creates a fresh base repository bound to the provided adapter.
 *
 * Resolving the registered constructor through `Repository.forModel` guarantees
 * the returned instance is bound to the given adapter (matching the verified
 * `GraphWorkspaceRepository` pattern).
 *
 * @param adapter - The adapter backing knowledge persistence.
 * @returns A repository bound to the adapter.
 */
export function createKnowledgeBaseRepository(
  adapter: KnowledgeAdapter
): KnowledgeBaseRepository {
  const Registered = Repository.forModel(
    KnowledgeBaseModel,
    adapter.alias
  ).constructor as new (adapter: KnowledgeAdapter) => KnowledgeBaseRepository;
  return new Registered(adapter);
}

/**
 * Creates a fresh document repository bound to the provided adapter.
 *
 * @param adapter - The adapter backing knowledge persistence.
 * @returns A repository bound to the adapter.
 */
export function createKnowledgeDocumentRepository(
  adapter: KnowledgeAdapter
): KnowledgeDocumentRepository {
  const Registered = Repository.forModel(
    KnowledgeDocumentModel,
    adapter.alias
  ).constructor as new (
    adapter: KnowledgeAdapter
  ) => KnowledgeDocumentRepository;
  return new Registered(adapter);
}

/**
 * Creates a fresh chunk repository bound to the provided adapter.
 *
 * @param adapter - The adapter backing knowledge persistence.
 * @returns A repository bound to the adapter.
 */
export function createKnowledgeChunkRepository(
  adapter: KnowledgeAdapter
): KnowledgeChunkRepository {
  const Registered = Repository.forModel(
    KnowledgeChunkModel,
    adapter.alias
  ).constructor as new (
    adapter: KnowledgeAdapter
  ) => KnowledgeChunkRepository;
  return new Registered(adapter);
}
