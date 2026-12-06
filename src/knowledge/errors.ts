/**
 * @module integrations/knowledge/errors
 * @summary Typed errors for the knowledge-base lifecycle service (P2-03).
 * @description Every failure in the knowledge service is a Decaf error with a
 * stable name and HTTP-style code so callers (and the graph node that wraps the
 * service) can fail closed with a typed, inspectable cause instead of a raw
 * `Error`.
 */
import { InternalError } from "@decaf-ts/db-decorators";

/** Base class for every knowledge-service failure. */
export class KnowledgeError extends InternalError {
  constructor(msg: string | Error, name = "KnowledgeError", code = 500) {
    super(msg, name, code);
    this.name = name;
  }
}

/** Raised when a knowledge configuration or lifecycle input is invalid. */
export class KnowledgeValidationError extends KnowledgeError {
  constructor(msg: string | Error) {
    super(msg, "KnowledgeValidationError", 400);
  }
}

/** Raised when a referenced knowledge base, document, or chunk is absent. */
export class KnowledgeNotFoundError extends KnowledgeError {
  constructor(msg: string | Error) {
    super(msg, "KnowledgeNotFoundError", 404);
  }
}

/** Raised when a caller tries to reach a resource outside its tenancy scope. */
export class KnowledgeAccessError extends KnowledgeError {
  constructor(msg: string | Error) {
    super(msg, "KnowledgeAccessError", 403);
  }
}

/**
 * Raised when a vector-store provider has no bound implementation. The service
 * never fabricates a store for an unbound provider; it fails closed here.
 */
export class KnowledgeProviderError extends KnowledgeError {
  constructor(msg: string | Error) {
    super(msg, "KnowledgeProviderError", 503);
  }
}
