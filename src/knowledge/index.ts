/**
 * @module integrations/knowledge
 * @summary Reusable knowledge-base lifecycle service (P2-03).
 * @description Exposes the JSON-safe knowledge contracts, configuration
 * normalization/projection, deterministic chunking, the offline hashing
 * embedder, the in-memory vector store + provider registry, the persisted
 * base/document/chunk models and repositories, and the {@link KnowledgeService}
 * that runs the document → chunk → embed → store → search lifecycle. The
 * `core.agent.knowledge` mastra node is the thin adapter over this service.
 */
export * from "./errors";
export * from "./types";
export * from "./config";
export * from "./chunking";
export * from "./embedding";
export * from "./vector-store";
export * from "./models";
export * from "./repository";
export * from "./service";
