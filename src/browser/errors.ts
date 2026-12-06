// Typed failures for the reusable browser service and the `core.io.browser`
// node (P2-05). Every failure is a Decaf error with a stable name and
// HTTP-style code so a node can fail closed with an inspectable cause instead
// of a raw Error.

import { InternalError } from "@decaf-ts/db-decorators";

/** Base class for every browser-service failure. */
export class BrowserError extends InternalError {
  constructor(msg: string | Error, name = "BrowserError", code = 500) {
    super(msg, name, code);
    this.name = name;
  }
}

/** Raised for invalid configuration or action input. */
export class BrowserValidationError extends BrowserError {
  constructor(msg: string | Error) {
    super(msg, "BrowserValidationError", 400);
  }
}

/** Raised when a persisted browser profile is missing. */
export class BrowserNotFoundError extends BrowserError {
  constructor(msg: string | Error) {
    super(msg, "BrowserNotFoundError", 404);
  }
}

/** Raised when a profile is read or written outside its owner/namespace scope. */
export class BrowserAccessError extends BrowserError {
  constructor(msg: string | Error) {
    super(msg, "BrowserAccessError", 403);
  }
}

/**
 * Raised when no driver/provider is bound, or when the configured provider
 * package (Playwright) is not installed. The service never fabricates a
 * browser for an unbound provider; it fails closed here.
 */
export class BrowserBindingError extends BrowserError {
  constructor(msg: string | Error) {
    super(msg, "BrowserBindingError", 503);
  }
}

/** Raised when a browser action fails at the provider boundary. */
export class BrowserActionError extends BrowserError {
  readonly action?: string;

  constructor(msg: string | Error, action?: string) {
    super(msg, "BrowserActionError", 502);
    if (action !== undefined) this.action = action;
  }
}

/** Raised when navigation is blocked by the URL policy or fails in transport. */
export class BrowserTransportError extends BrowserError {
  readonly status?: number;

  constructor(msg: string | Error, status?: number) {
    super(msg, "BrowserTransportError", 502);
    if (status !== undefined) this.status = status;
  }
}
