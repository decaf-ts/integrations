// Typed failures for the reusable A2A client and bindings (P2-04). Every failure
// is a Decaf error with a stable name and HTTP-style code so a node can fail
// closed with an inspectable cause instead of a raw Error.

import { InternalError } from "@decaf-ts/db-decorators";

export class A2AError extends InternalError {
  constructor(msg: string | Error, name = "A2AError", code = 500) {
    super(msg, name, code);
    this.name = name;
  }
}

export class A2AValidationError extends A2AError {
  constructor(msg: string | Error) {
    super(msg, "A2AValidationError", 400);
  }
}

export class A2ANotFoundError extends A2AError {
  constructor(msg: string | Error) {
    super(msg, "A2ANotFoundError", 404);
  }
}

export class A2AAccessError extends A2AError {
  constructor(msg: string | Error) {
    super(msg, "A2AAccessError", 403);
  }
}

// Raised when the external agent endpoint / transport is not bound. The client
// never fabricates an agent for an unbound binding; it fails closed here.
export class A2ABindingError extends A2AError {
  constructor(msg: string | Error) {
    super(msg, "A2ABindingError", 503);
  }
}

// Raised when the external agent cannot be reached or returns a non-JSON-RPC
// transport failure (network error, timeout, non-2xx HTTP status).
export class A2ATransportError extends A2AError {
  readonly status?: number;

  constructor(msg: string | Error, status?: number) {
    super(msg, "A2ATransportError", 502);
    if (status !== undefined) this.status = status;
  }
}

// Raised when an external agent answers with a JSON-RPC error object, or when
// its response does not match the A2A wire contract.
export class A2AAgentError extends A2AError {
  readonly rpcCode?: number;
  readonly taskId?: string;

  constructor(msg: string | Error, rpcCode?: number, taskId?: string) {
    super(msg, "A2AAgentError", 502);
    if (rpcCode !== undefined) this.rpcCode = rpcCode;
    if (taskId !== undefined) this.taskId = taskId;
  }
}
