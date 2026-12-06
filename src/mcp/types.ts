/**
 * Configuration and protocol value types for the MCP client and manager.
 * Types only -- no runtime code.
 * @module mcp/types
 */

/**
 * @description Resolves `${credential:REF}` templates before an MCP server
 * connects
 * @summary Structurally compatible with the credentials seam
 * `CredentialResolver`; `resolveReference` is optional and, when present, is
 * used to capture the exact secret value so diagnostics can be redacted.
 * @interface CredentialTemplateResolver
 * @category MCP
 */
export interface CredentialTemplateResolver {
  resolve(value: string): Promise<string>;
  resolveReference?(
    reference: string
  ): Promise<{ value: string } | string>;
}

/**
 * @description Connection over a spawned child process using newline-delimited
 * JSON-RPC
 * @interface McpStdioServerConfig
 * @category MCP
 */
export interface McpStdioServerConfig {
  transport: "stdio";
  /** Stable local namespace for model-facing tool names. */
  serverName: string;
  /** Executable used to start the server. */
  command: string;
  /** Arguments passed without shell interpolation. */
  args?: string[];
  /** Extra environment variables merged over the ambient process env. */
  env?: Record<string, string>;
  /** Working directory for the child process. */
  cwd?: string;
  /** Timeout for one `tools/call`/`resources/read` request in milliseconds. */
  toolCallTimeoutMs?: number;
  /** Budget for one connection attempt plus the initial tool listing. */
  startupTimeoutMs?: number;
  /** Budget for transport closure and local cleanup in milliseconds. */
  closeTimeoutMs?: number;
}

/**
 * @description Connection over the Streamable HTTP transport (JSON or SSE
 * responses)
 * @interface McpHttpServerConfig
 * @category MCP
 */
export interface McpHttpServerConfig {
  transport: "streamable-http";
  /** Stable local namespace for model-facing tool names. */
  serverName: string;
  /** MCP endpoint URL. */
  url: string;
  /** Additional headers attached to every MCP request. */
  headers?: Record<string, string>;
  /** Timeout for one `tools/call`/`resources/read` request in milliseconds. */
  toolCallTimeoutMs?: number;
  /** Budget for one connection attempt plus the initial tool listing. */
  startupTimeoutMs?: number;
  /** Budget for transport closure and local cleanup in milliseconds. */
  closeTimeoutMs?: number;
}

/**
 * @description Configuration for one stdio or Streamable HTTP MCP server
 * @typedef McpServerConfig
 * @category MCP
 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/**
 * @description One tool advertised by an MCP server
 * @interface McpToolDescriptor
 * @category MCP
 */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/**
 * @description One resource advertised by an MCP server
 * @interface McpResourceDescriptor
 * @category MCP
 */
export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

/**
 * @description One content block returned by `tools/call`
 * @summary Kept structural: text, image, audio, resource and resource_link
 * blocks are all preserved with their discriminator and payload fields.
 * @interface McpContentBlock
 * @category MCP
 */
export interface McpContentBlock {
  type: string;
  [key: string]: unknown;
}

/**
 * @description Result of one `tools/call`
 * @interface McpToolResult
 * @category MCP
 */
export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
}

/**
 * @description One resource read result
 * @interface McpResourceReadResult
 * @category MCP
 */
export interface McpResourceReadResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  }>;
}

/**
 * @description One registered MCP tool with its stable public identity
 * @summary `serverName`+`rawName` is the stable identity; `publicName` is the
 * collision-free model-facing name produced by `publicToolName`.
 * @interface McpRegisteredTool
 * @category MCP
 */
export interface McpRegisteredTool {
  serverName: string;
  rawName: string;
  publicName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * @description Runtime states of one managed MCP server
 * @typedef McpServerState
 * @category MCP
 */
export type McpServerState =
  | "disabled"
  | "connecting"
  | "connected"
  | "failed"
  | "closed";

/**
 * @description Status snapshot of one managed MCP server
 * @interface McpServerStatus
 * @category MCP
 */
export interface McpServerStatus {
  state: McpServerState;
  toolCount: number;
  lastError?: string;
}

/**
 * @description Management view of one managed MCP server
 * @interface McpServerView
 * @category MCP
 */
export interface McpServerView {
  name: string;
  transport: McpServerConfig["transport"];
  enabled: boolean;
  status: McpServerStatus;
}

/**
 * @description Options shared by the client and manager
 * @interface McpOptions
 * @category MCP
 */
export interface McpOptions {
  /** Credential template resolver; required when any config carries a reference. */
  resolver?: CredentialTemplateResolver;
  /** Factory override used by tests to inject a transport. */
  transportFactory?: McpTransportFactory;
  /** Fetch implementation for the HTTP transport (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Clock used for timestamps; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * @description Minimal transport contract a client drives
 * @interface McpTransportLike
 * @category MCP
 */
export interface McpTransportLike {
  start(): Promise<void>;
  request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

/**
 * @description Factory the client uses to create a transport from a resolved
 * config
 * @typedef McpTransportFactory
 * @category MCP
 */
export type McpTransportFactory = (
  config: McpServerConfig,
  options: {
    defaultTimeoutMs?: number;
    closeTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    onDiagnostic?: (line: string) => void;
  }
) => McpTransportLike;
