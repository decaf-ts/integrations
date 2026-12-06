import { InternalError } from "@decaf-ts/db-decorators";

/**
 * @description Stable machine codes emitted by the MCP module
 * @summary Covers configuration, transport, protocol, lifecycle and tool
 * failures so callers can branch without parsing messages.
 * @typedef McpErrorCode
 * @category MCP
 */
export type McpErrorCode =
  | "MCP_CONFIGURATION_ERROR"
  | "MCP_SERVER_EXISTS"
  | "MCP_SERVER_NOT_FOUND"
  | "MCP_SERVER_DISABLED"
  | "MCP_CONNECTION_ERROR"
  | "MCP_TIMEOUT"
  | "MCP_CANCELLED"
  | "MCP_PROTOCOL_ERROR"
  | "MCP_SERVER_ERROR"
  | "MCP_TOOL_NOT_FOUND"
  | "MCP_TOOL_ERROR"
  | "MCP_UNSUPPORTED_OPERATION"
  | "MCP_DISPOSED";

export interface McpErrorOptions {
  /** The remote JSON-RPC error code when the failure came from the server. */
  rpcCode?: number;
  /** Extra structured detail, never credentials (redacted before construction). */
  details?: Record<string, unknown>;
  /** Underlying failure. */
  cause?: unknown;
}

/**
 * @description Base error for every MCP failure
 * @summary Extends the decaf `InternalError` hierarchy; `mcpCode` carries the
 * stable machine code while `name` stays `McpError` so harness error
 * normalization can surface it to the model.
 * @class McpError
 * @extends InternalError
 * @category MCP
 */
export class McpError extends InternalError {
  readonly mcpCode: McpErrorCode;
  readonly rpcCode?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    mcpCode: McpErrorCode,
    message: string,
    options: McpErrorOptions = {}
  ) {
    super(message, "McpError", 500);
    this.mcpCode = mcpCode;
    this.name = "McpError";
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options.details !== undefined) this.details = options.details;
    if (options.cause !== undefined) (this as any).cause = options.cause;
  }
}

/**
 * @description Narrow an unknown value to an {@link McpError}
 * @param {unknown} value - value to inspect.
 * @returns {boolean} true when `value` is an McpError instance.
 * @function isMcpError
 * @category MCP
 */
export function isMcpError(value: unknown): value is McpError {
  return value instanceof McpError;
}
