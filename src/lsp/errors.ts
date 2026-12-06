import { InternalError } from "@decaf-ts/db-decorators";

export type LspErrorCode =
  | "LSP_CONFIGURATION_ERROR"
  | "LSP_INVALID_PROVIDER"
  | "LSP_CONFLICT"
  | "LSP_UNAVAILABLE"
  | "LSP_DISPOSED"
  | "LSP_UNSUPPORTED_OPERATION"
  | "LSP_UNSUPPORTED_ENCODING"
  | "LSP_MALFORMED_RESPONSE"
  | "LSP_PROTOCOL_ERROR"
  | "LSP_MESSAGE_TOO_LARGE"
  | "LSP_SERVER_ERROR"
  | "LSP_SERVER_EXITED"
  | "LSP_SPAWN_FAILED"
  | "LSP_TIMEOUT"
  | "LSP_REQUEST_CANCELLED"
  | "LSP_FILE_NOT_FOUND"
  | "LSP_FILE_OUTSIDE_WORKSPACE"
  | "LSP_FILE_TOO_LARGE";

export interface LspErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
}

function httpStatusFor(code: LspErrorCode): number {
  switch (code) {
    case "LSP_CONFIGURATION_ERROR":
    case "LSP_INVALID_PROVIDER":
      return 400;
    case "LSP_UNAVAILABLE":
    case "LSP_FILE_NOT_FOUND":
      return 404;
    case "LSP_CONFLICT":
      return 409;
    case "LSP_DISPOSED":
    case "LSP_REQUEST_CANCELLED":
      return 499;
    case "LSP_TIMEOUT":
      return 504;
    default:
      return 500;
  }
}

export class LspError extends InternalError {
  readonly lspCode: LspErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    lspCode: LspErrorCode,
    message: string,
    options: LspErrorOptions = {}
  ) {
    super(message, "LspError", httpStatusFor(lspCode));
    this.name = "LspError";
    this.lspCode = lspCode;
    if (options.details !== undefined) this.details = options.details;
    if (options.cause !== undefined) (this as any).cause = options.cause;
  }
}

export function isLspError(value: unknown): value is LspError {
  return value instanceof LspError;
}
