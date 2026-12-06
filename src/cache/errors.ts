// Typed failures for the reusable cache service (P2-07). Every failure is a
// Decaf error with a stable name and HTTP-style code so a caller can fail
// closed with an inspectable cause instead of a raw Error.

import { InternalError } from "@decaf-ts/db-decorators";

/** Base class for every cache-service failure. */
export class CacheError extends InternalError {
  constructor(msg: string | Error, name = "CacheError", code = 500) {
    super(msg, name, code);
    this.name = name;
  }
}

/** Raised for invalid configuration, keys, scopes, or TTLs. */
export class CacheValidationError extends CacheError {
  constructor(msg: string | Error) {
    super(msg, "CacheValidationError", 400);
  }
}

/** Raised when a key is read or written outside its owner/namespace scope. */
export class CacheAccessError extends CacheError {
  constructor(msg: string | Error) {
    super(msg, "CacheAccessError", 403);
  }
}

/**
 * Raised when no driver is bound for the configured provider. The service never
 * fabricates a cache for an unbound provider; it fails closed here.
 */
export class CacheBindingError extends CacheError {
  constructor(msg: string | Error) {
    super(msg, "CacheBindingError", 503);
  }
}

/** Raised when a value is not JSON-safe or cannot be deserialized. */
export class CacheSerializationError extends CacheError {
  constructor(msg: string | Error) {
    super(msg, "CacheSerializationError", 500);
  }
}
