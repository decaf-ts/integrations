import { McpClient } from "./McpClient";
import { McpError, isMcpError } from "./errors";
import { assertServerName, publicToolName } from "./names";
import type {
  McpOptions,
  McpRegisteredTool,
  McpResourceDescriptor,
  McpResourceReadResult,
  McpServerConfig,
  McpServerStatus,
  McpServerView,
  McpToolDescriptor,
  McpToolResult,
} from "./types";

interface ManagedRecord {
  config: McpServerConfig;
  enabled: boolean;
  client?: McpClient;
  status: McpServerStatus;
  tools: McpRegisteredTool[];
}

/**
 * @description Fleet manager for a set of MCP server clients
 * @summary Registers stdio and HTTP servers, connects them, discovers their
 * tools under collision-free public names, and exposes enable/disable/restart
 * lifecycle operations plus aggregated tool calls. One manager owns the
 * instance table; disposers and lifecycle operations are serialized per server.
 * @class McpManager
 * @category MCP
 */
export class McpManager {
  private readonly options: McpOptions;
  private readonly records = new Map<string, ManagedRecord>();
  private readonly listeners = new Set<(view: McpServerView) => void>();
  private disposed = false;

  constructor(options: McpOptions = {}) {
    this.options = options;
  }

  /**
   * @description Register and (by default) connect one server
   * @param {McpServerConfig} config - the server configuration.
   * @param {Object} [options] - `enabled` defaults to true.
   * @returns {Promise<McpServerView>} the registered server view.
   * @throws {McpError} `MCP_SERVER_EXISTS` for a duplicate name; connection
   * failures are recorded in status and rethrown.
   */
  async addServer(
    config: McpServerConfig,
    options: { enabled?: boolean } = {}
  ): Promise<McpServerView> {
    this.assertLive();
    const name = assertServerName(config.serverName);
    if (this.records.has(name)) {
      throw new McpError(
        "MCP_SERVER_EXISTS",
        `MCP server "${name}" is already registered`
      );
    }
    const record: ManagedRecord = {
      config: { ...config, serverName: name } as McpServerConfig,
      enabled: options.enabled ?? true,
      status: { state: "disabled", toolCount: 0 },
      tools: [],
    };
    this.records.set(name, record);
    if (record.enabled) await this.connectRecord(record);
    else this.emit(record);
    return this.view(record);
  }

  /**
   * @description Remove a server, closing its client and withdrawing its tools
   * @param {string} name - the server name.
   * @returns {Promise<void>}
   */
  async removeServer(name: string): Promise<void> {
    const record = this.requireRecord(name);
    await this.closeRecord(record);
    this.records.delete(name);
    this.emit(record);
  }

  /**
   * @description Enable and connect a server
   * @param {string} name - the server name.
   * @returns {Promise<McpServerView>} the updated view.
   */
  async enableServer(name: string): Promise<McpServerView> {
    const record = this.requireRecord(name);
    record.enabled = true;
    if (record.status.state !== "connected") {
      await this.closeClient(record);
      await this.connectRecord(record);
    }
    return this.view(record);
  }

  /**
   * @description Disable a server, closing its client and withdrawing its tools
   * @param {string} name - the server name.
   * @returns {Promise<McpServerView>} the updated view.
   */
  async disableServer(name: string): Promise<McpServerView> {
    const record = this.requireRecord(name);
    record.enabled = false;
    await this.closeRecord(record);
    record.status = { state: "disabled", toolCount: 0 };
    record.tools = [];
    this.emit(record);
    return this.view(record);
  }

  /**
   * @description Rebuild a server from its stored configuration
   * @param {string} name - the server name.
   * @returns {Promise<McpServerView>} the updated view.
   */
  async restartServer(name: string): Promise<McpServerView> {
    const record = this.requireRecord(name);
    record.enabled = true;
    await this.closeClient(record);
    record.tools = [];
    await this.connectRecord(record);
    return this.view(record);
  }

  /**
   * @description Re-discover a connected server's tools
   * @param {string} name - the server name.
   * @returns {Promise<McpRegisteredTool[]>} the server's registered tools.
   */
  async refreshTools(name: string): Promise<McpRegisteredTool[]> {
    const record = this.requireRecord(name);
    if (!record.client || record.status.state !== "connected") {
      throw new McpError(
        "MCP_SERVER_DISABLED",
        `MCP server "${name}" is not connected`
      );
    }
    const descriptors = await record.client.listTools();
    record.tools = this.buildTools(record, descriptors);
    record.status = {
      state: "connected",
      toolCount: record.tools.length,
    };
    this.emit(record);
    return [...record.tools];
  }

  /**
   * @description List managed servers
   * @returns {McpServerView[]} one view per registered server.
   */
  listServers(): McpServerView[] {
    return [...this.records.values()].map((record) => this.view(record));
  }

  /**
   * @description Read one managed server's view
   * @param {string} name - the server name.
   * @returns {McpServerView | undefined} the view when registered.
   */
  getServer(name: string): McpServerView | undefined {
    const record = this.records.get(name);
    return record ? this.view(record) : undefined;
  }

  /**
   * @description List every tool exposed by enabled, connected servers
   * @returns {McpRegisteredTool[]} tools with collision-free public names.
   */
  listTools(): McpRegisteredTool[] {
    const tools: McpRegisteredTool[] = [];
    for (const record of this.records.values()) {
      if (!record.enabled || record.status.state !== "connected") continue;
      tools.push(...record.tools);
    }
    return tools;
  }

  /**
   * @description Resolve one registered tool by public name
   * @param {string} publicNameParam - the model-facing public name.
   * @returns {McpRegisteredTool | undefined} the tool when registered.
   */
  getTool(publicNameParam: string): McpRegisteredTool | undefined {
    return this.listTools().find(
      (tool) => tool.publicName === publicNameParam
    );
  }

  /**
   * @description Call one tool on a managed server
   * @param {string} serverName - the server name.
   * @param {string} rawName - the server's own tool name.
   * @param {Record<string, any>} args - decoded arguments.
   * @returns {Promise<McpToolResult>} the normalized result.
   * @throws {McpError} for a missing/disabled server or a missing tool.
   */
  async callTool(
    serverName: string,
    rawName: string,
    args: Record<string, any> = {}
  ): Promise<McpToolResult> {
    const record = this.requireRecord(serverName);
    if (record.status.state !== "connected" || !record.client) {
      throw new McpError(
        "MCP_SERVER_DISABLED",
        `MCP server "${serverName}" is not connected`
      );
    }
    if (!record.tools.some((tool) => tool.rawName === rawName)) {
      await this.refreshTools(serverName);
    }
    if (!record.tools.some((tool) => tool.rawName === rawName)) {
      throw new McpError(
        "MCP_TOOL_NOT_FOUND",
        `MCP server "${serverName}" does not expose tool "${rawName}"`
      );
    }
    return record.client.callTool(rawName, args ?? {});
  }

  /**
   * @description List resources from a managed server
   * @param {string} serverName - the server name.
   * @returns {Promise<McpResourceDescriptor[]>} advertised resources.
   */
  async listResources(
    serverName: string
  ): Promise<McpResourceDescriptor[]> {
    const record = this.requireConnected(serverName);
    return record.client!.listResources();
  }

  /**
   * @description Read one resource from a managed server
   * @param {string} serverName - the server name.
   * @param {string} uri - the resource URI.
   * @returns {Promise<McpResourceReadResult>} the contents.
   */
  async readResource(
    serverName: string,
    uri: string
  ): Promise<McpResourceReadResult> {
    const record = this.requireConnected(serverName);
    return record.client!.readResource(uri);
  }

  /**
   * @description Subscribe to server view changes
   * @param {function(McpServerView): void} listener - change callback.
   * @returns {function(): void} an idempotent unsubscribe.
   */
  onDidChange(
    listener: (view: McpServerView) => void
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * @description Close every client and reject further operations
   * @returns {Promise<void>}
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of this.records.values()) {
      await this.closeClient(record);
    }
    this.records.clear();
    this.listeners.clear();
  }

  private async connectRecord(record: ManagedRecord): Promise<void> {
    this.assertLive();
    const name = record.config.serverName;
    record.status = { state: "connecting", toolCount: 0 };
    this.emit(record);
    const client = new McpClient(record.config, this.options);
    try {
      await client.connect();
      const descriptors = await client.listTools();
      record.client = client;
      record.tools = this.buildTools(record, descriptors);
      record.status = {
        state: "connected",
        toolCount: record.tools.length,
      };
      this.emit(record);
    } catch (error: unknown) {
      record.client = undefined;
      record.tools = [];
      const failure = isMcpError(error)
        ? error
        : new McpError(
            "MCP_CONNECTION_ERROR",
            `MCP server "${name}" failed to connect: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: error }
          );
      record.status = {
        state: "failed",
        toolCount: 0,
        lastError: failure.message,
      };
      this.emit(record);
      try {
        await client.close();
      } catch {
        // The client may have failed before its transport started.
      }
      throw failure;
    }
  }

  private buildTools(
    record: ManagedRecord,
    descriptors: McpToolDescriptor[]
  ): McpRegisteredTool[] {
    const tools: McpRegisteredTool[] = [];
    const publicNames = new Set<string>();
    const rawNames = new Set<string>();
    for (const descriptor of descriptors) {
      const publicName = publicToolName(
        record.config.serverName,
        descriptor.name
      );
      if (publicNames.has(publicName) || rawNames.has(descriptor.name)) {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          `MCP server "${record.config.serverName}" listed a duplicate tool "${descriptor.name}"`
        );
      }
      publicNames.add(publicName);
      rawNames.add(descriptor.name);
      tools.push({
        serverName: record.config.serverName,
        rawName: descriptor.name,
        publicName,
        description: descriptor.description ?? "",
        inputSchema:
          descriptor.inputSchema ?? {
            type: "object",
            additionalProperties: true,
          },
      });
    }
    return tools;
  }

  private async closeRecord(record: ManagedRecord): Promise<void> {
    await this.closeClient(record);
    record.status = { state: "closed", toolCount: 0 };
    record.tools = [];
  }

  private async closeClient(record: ManagedRecord): Promise<void> {
    const client = record.client;
    record.client = undefined;
    if (!client) return;
    try {
      await client.close();
    } catch {
      // Closing a failed client is best-effort.
    }
  }

  private requireRecord(name: string): ManagedRecord {
    this.assertLive();
    const record = this.records.get(name);
    if (!record) {
      throw new McpError(
        "MCP_SERVER_NOT_FOUND",
        `MCP server "${name}" is not registered`
      );
    }
    return record;
  }

  private requireConnected(name: string): ManagedRecord {
    const record = this.requireRecord(name);
    if (!record.enabled || record.status.state !== "connected" || !record.client) {
      throw new McpError(
        "MCP_SERVER_DISABLED",
        `MCP server "${name}" is not connected`
      );
    }
    return record;
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new McpError("MCP_DISPOSED", "MCP manager is disposed");
    }
  }

  private view(record: ManagedRecord): McpServerView {
    return {
      name: record.config.serverName,
      transport: record.config.transport,
      enabled: record.enabled,
      status: { ...record.status },
    };
  }

  private emit(record: ManagedRecord): void {
    if (this.disposed) return;
    const view = this.view(record);
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch {
        // A listener failure must not break lifecycle operations.
      }
    }
  }
}

/**
 * @description Re-export the deterministic public-name helper beside the
 * manager so adapters do not need the internal `names` module
 * @function mcpPublicToolName
 * @category MCP
 */
export { publicToolName as mcpPublicToolName };
