import { McpError, isMcpError } from "./errors";
import { assertServerName } from "./names";
import {
  createSecretRedactor,
  resolveCredentialTemplates,
} from "./templates";
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_STARTUP_TIMEOUT_MS,
  defaultTransportFactory,
} from "./transport";
import type {
  McpContentBlock,
  McpOptions,
  McpResourceDescriptor,
  McpResourceReadResult,
  McpServerConfig,
  McpServerState,
  McpServerStatus,
  McpToolDescriptor,
  McpToolResult,
  McpTransportLike,
} from "./types";

/**
 * @description MCP protocol version this client negotiates
 * @summary Servers may reply with a different version; the reply is retained
 * but the request version is fixed so behavior is deterministic.
 * @const MCP_PROTOCOL_VERSION
 * @category MCP
 */
export const MCP_PROTOCOL_VERSION = "2024-11-05";

interface McpInitializeResult {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
}

/**
 * @description One MCP client bound to a single configured server
 * @summary Owns the transport lifecycle, the initialize handshake, tool and
 * resource discovery, and credential-template resolution/redaction. Tool names
 * are namespaced by the manager, not here.
 * @class McpClient
 * @category MCP
 */
export class McpClient {
  readonly config: McpServerConfig;
  private readonly options: McpOptions;
  private transport?: McpTransportLike;
  private redact: (text: string) => string = (text) => text;
  private statusValue: McpServerStatus = {
    state: "closed",
    toolCount: 0,
  };
  private protocolVersion = MCP_PROTOCOL_VERSION;
  private serverInfo?: { name?: string; version?: string };
  private capabilities: Record<string, unknown> = {};

  constructor(config: McpServerConfig, options: McpOptions = {}) {
    assertServerName(config.serverName);
    this.config = config;
    this.options = options;
  }

  get serverName(): string {
    return this.config.serverName;
  }

  get state(): McpServerState {
    return this.statusValue.state;
  }

  get status(): McpServerStatus {
    return { ...this.statusValue };
  }

  get server(): { name?: string; version?: string } | undefined {
    return this.serverInfo ? { ...this.serverInfo } : undefined;
  }

  get negotiatedProtocolVersion(): string {
    return this.protocolVersion;
  }

  get serverCapabilities(): Record<string, unknown> {
    return { ...this.capabilities };
  }

  /**
   * @description Resolve credentials, start the transport and complete the
   * `initialize` / `notifications/initialized` handshake
   * @returns {Promise<void>} resolves once connected.
   * @throws {McpError} on configuration, credential, transport, or protocol
   * failure. The failure is redacted and recorded in `status`.
   */
  async connect(): Promise<void> {
    if (this.statusValue.state === "connected") return;
    this.setStatus({ state: "connecting", toolCount: 0 });
    let transport: McpTransportLike | undefined;
    try {
      const resolved = await resolveCredentialTemplates(
        this.config,
        this.options.resolver
      );
      this.redact = createSecretRedactor(resolved.secrets);
      const factory =
        this.options.transportFactory ?? defaultTransportFactory;
      transport = factory(resolved.config, {
        defaultTimeoutMs:
          resolved.config.toolCallTimeoutMs ??
          DEFAULT_MCP_CALL_TIMEOUT_MS,
        closeTimeoutMs: resolved.config.closeTimeoutMs,
        fetchImpl: this.options.fetchImpl,
      });
      this.transport = transport;
      await transport.start();
      const init = (await transport.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: "decaf-harness-mcp",
            version: "1.0.0",
          },
        },
        {
          timeoutMs:
            resolved.config.startupTimeoutMs ??
            DEFAULT_MCP_STARTUP_TIMEOUT_MS,
        }
      )) as McpInitializeResult;
      this.assertInitialize(init);
      this.protocolVersion =
        typeof init.protocolVersion === "string"
          ? init.protocolVersion
          : MCP_PROTOCOL_VERSION;
      this.capabilities =
        init.capabilities && typeof init.capabilities === "object"
          ? init.capabilities
          : {};
      this.serverInfo = init.serverInfo;
      await transport.notify("notifications/initialized");
      this.setStatus({ state: "connected", toolCount: 0 });
    } catch (error: unknown) {
      const failure = this.asFailure(error, "connect");
      this.transport = undefined;
      if (transport) {
        try {
          await transport.close();
        } catch {
          // The transport already failed; cleanup is best-effort.
        }
      }
      this.setStatus({
        state: "failed",
        toolCount: 0,
        lastError: failure.message,
      });
      throw failure;
    }
  }

  /**
   * @description List the tools advertised by the connected server
   * @returns {Promise<McpToolDescriptor[]>} normalized tool descriptors.
   * @throws {McpError} when not connected or the listing fails.
   */
  async listTools(): Promise<McpToolDescriptor[]> {
    const transport = this.requireTransport("tools/list");
    let result: unknown;
    try {
      result = await transport.request(
        "tools/list",
        {},
        { timeoutMs: this.callTimeout }
      );
    } catch (error: unknown) {
      if (isMethodNotFound(error)) return [];
      throw this.asFailure(error, "tools/list");
    }
    this.setStatus({
      state: "connected",
      toolCount: 0,
    });
    const tools = (result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) return [];
    const normalized: McpToolDescriptor[] = [];
    for (const item of tools) {
      const tool = normalizeTool(item);
      if (tool) normalized.push(tool);
    }
    this.setStatus({
      state: "connected",
      toolCount: normalized.length,
    });
    return normalized;
  }

  /**
   * @description Call one tool on the connected server
   * @param {string} rawName - the server's own tool name.
   * @param {Record<string, any>} args - decoded arguments.
   * @returns {Promise<McpToolResult>} the normalized result (never throws for an
   * MCP `isError` result).
   * @throws {McpError} for transport/protocol failures.
   */
  async callTool(
    rawName: string,
    args: Record<string, any> = {}
  ): Promise<McpToolResult> {
    const transport = this.requireTransport("tools/call");
    try {
      const result = await transport.request(
        "tools/call",
        { name: rawName, arguments: args ?? {} },
        { timeoutMs: this.callTimeout }
      );
      return normalizeToolResult(result, this.redact);
    } catch (error: unknown) {
      throw this.asFailure(error, `tool "${rawName}"`);
    }
  }

  /**
   * @description List resources advertised by the connected server
   * @returns {Promise<McpResourceDescriptor[]>} normalized resources.
   */
  async listResources(): Promise<McpResourceDescriptor[]> {
    const transport = this.requireTransport("resources/list");
    let result: unknown;
    try {
      result = await transport.request(
        "resources/list",
        {},
        { timeoutMs: this.callTimeout }
      );
    } catch (error: unknown) {
      if (isMethodNotFound(error)) return [];
      throw this.asFailure(error, "resources/list");
    }
    const resources = (result as { resources?: unknown } | undefined)
      ?.resources;
    if (!Array.isArray(resources)) return [];
    return resources
      .map(normalizeResource)
      .filter((item): item is McpResourceDescriptor => item !== undefined);
  }

  /**
   * @description Read one resource by URI
   * @param {string} uri - the resource URI.
   * @returns {Promise<McpResourceReadResult>} the resource contents.
   */
  async readResource(uri: string): Promise<McpResourceReadResult> {
    const transport = this.requireTransport("resources/read");
    try {
      const result = await transport.request(
        "resources/read",
        { uri },
        { timeoutMs: this.callTimeout }
      );
      const contents = (result as { contents?: unknown } | undefined)
        ?.contents;
      if (!Array.isArray(contents)) {
        return { contents: [] };
      }
      return {
        contents: contents
          .filter(
            (item): item is Record<string, unknown> =>
              typeof item === "object" && item !== null
          )
          .map((item) => ({
            uri: String(item.uri ?? uri),
            ...(typeof item.mimeType === "string"
              ? { mimeType: item.mimeType }
              : {}),
            ...(typeof item.text === "string" ? { text: item.text } : {}),
            ...(typeof item.blob === "string" ? { blob: item.blob } : {}),
          })),
      };
    } catch (error: unknown) {
      throw this.asFailure(error, `resource "${uri}"`);
    }
  }

  /**
   * @description Close the transport and mark the client closed
   * @returns {Promise<void>}
   */
  async close(): Promise<void> {
    const transport = this.transport;
    this.transport = undefined;
    this.setStatus({ state: "closed", toolCount: 0 });
    if (transport) {
      try {
        await transport.close();
      } catch {
        // The server may already be gone; closure is best-effort.
      }
    }
  }

  /**
   * @description Redact resolved secret values from diagnostic text
   * @param {string} text - text to sanitize.
   * @returns {string} the redacted text.
   */
  formatDiagnostic(text: string): string {
    return this.redact(text);
  }

  private get callTimeout(): number {
    return (
      this.config.toolCallTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS
    );
  }

  private requireTransport(operation: string): McpTransportLike {
    if (this.statusValue.state !== "connected" || !this.transport) {
      throw new McpError(
        "MCP_CONNECTION_ERROR",
        `MCP client for "${this.config.serverName}" is not connected; cannot perform ${operation}`
      );
    }
    return this.transport;
  }

  private assertInitialize(result: unknown): void {
    if (
      !result ||
      typeof result !== "object" ||
      Array.isArray(result)
    ) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        `MCP server "${this.config.serverName}" returned an invalid initialize result`
      );
    }
  }

  private setStatus(status: McpServerStatus): void {
    this.statusValue = status;
  }

  private asFailure(error: unknown, operation: string): McpError {
    if (isMcpError(error)) {
      const message = this.redact(error.message);
      if (message === error.message) return error;
      return new McpError(error.mcpCode, message, {
        ...(error.rpcCode !== undefined ? { rpcCode: error.rpcCode } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
        cause: error,
      });
    }
    const detail = this.redact(
      error instanceof Error ? error.message : String(error)
    );
    return new McpError(
      "MCP_CONNECTION_ERROR",
      `MCP ${operation} failed for "${this.config.serverName}": ${detail}`,
      { cause: error }
    );
  }
}

function isMethodNotFound(error: unknown): boolean {
  return (
    isMcpError(error) &&
    error.mcpCode === "MCP_SERVER_ERROR" &&
    error.rpcCode === -32601
  );
}

function normalizeTool(value: unknown): McpToolDescriptor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name.length === 0) {
    return undefined;
  }
  const inputSchema =
    record.inputSchema &&
    typeof record.inputSchema === "object" &&
    !Array.isArray(record.inputSchema)
      ? (record.inputSchema as Record<string, unknown>)
      : { type: "object", additionalProperties: true };
  return {
    name: record.name,
    ...(typeof record.description === "string"
      ? { description: record.description }
      : {}),
    inputSchema,
  };
}

function normalizeResource(
  value: unknown
): McpResourceDescriptor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.uri !== "string" || record.uri.length === 0) {
    return undefined;
  }
  return {
    uri: record.uri,
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.description === "string"
      ? { description: record.description }
      : {}),
    ...(typeof record.mimeType === "string"
      ? { mimeType: record.mimeType }
      : {}),
  };
}

function normalizeToolResult(
  value: unknown,
  redact: (text: string) => string
): McpToolResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpError(
      "MCP_PROTOCOL_ERROR",
      "MCP server returned an invalid tools/call result"
    );
  }
  const record = value as Record<string, unknown>;
  const content = Array.isArray(record.content)
    ? (record.content as McpContentBlock[]).filter(
        (block): block is McpContentBlock =>
          typeof block === "object" && block !== null
      )
    : [];
  const failed = record.isError === true;
  // Match the upstream contract: only error text is redacted. Successful
  // results are returned verbatim so a server may intentionally return data
  // that coincides with a secret value.
  const projected = failed
    ? content.map((block) =>
        block.type === "text" && typeof block.text === "string"
          ? { ...block, text: redact(block.text) }
          : block
      )
    : content;
  return {
    content: projected,
    ...(failed ? { isError: true } : {}),
    ...(record.structuredContent !== undefined
      ? { structuredContent: record.structuredContent }
      : {}),
  };
}
