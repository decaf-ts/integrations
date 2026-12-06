import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { McpError } from "./errors";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
  McpTransportFactory,
  McpTransportLike,
} from "./types";

/**
 * @description Default per-request timeout for tool and resource calls
 * @const DEFAULT_MCP_CALL_TIMEOUT_MS
 * @category MCP
 */
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 60_000;

/**
 * @description Default startup budget (connection plus initial listing)
 * @const DEFAULT_MCP_STARTUP_TIMEOUT_MS
 * @category MCP
 */
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 30_000;

/**
 * @description Default budget for transport closure and cleanup
 * @const DEFAULT_MCP_CLOSE_TIMEOUT_MS
 * @category MCP
 */
export const DEFAULT_MCP_CLOSE_TIMEOUT_MS = 5_000;

interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcBase {
  jsonrpc: "2.0";
}

interface JsonRpcRequest extends JsonRpcBase {
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification extends JsonRpcBase {
  method: string;
  params?: unknown;
}

interface JsonRpcResponse extends JsonRpcBase {
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcErrorShape;
}

interface ServerRequest extends JsonRpcBase {
  id: number | string;
  method: string;
  params?: unknown;
}

type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse
  | ServerRequest;

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface JsonRpcPeerOptions {
  defaultTimeoutMs?: number;
  onDiagnostic?: (line: string) => void;
}

/**
 * @description Shared JSON-RPC 2.0 request/response correlation for the stdio
 * and HTTP transports
 * @summary Owns pending-request bookkeeping, per-request timeouts, external
 * cancellation, and minimal server-initiated requests (`ping`, `roots/list`).
 * @class JsonRpcPeer
 * @abstract
 * @category MCP
 */
export abstract class JsonRpcPeer {
  protected readonly defaultTimeoutMs: number;
  protected readonly onDiagnostic?: (line: string) => void;

  private counter = 0;
  private readonly pending = new Map<string, PendingEntry>();
  private closedError?: McpError;

  constructor(options: JsonRpcPeerOptions = {}) {
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
    this.onDiagnostic = options.onDiagnostic;
  }

  protected abstract send(
    message: JsonRpcMessage,
    signal?: AbortSignal
  ): Promise<void>;

  abstract close(): Promise<void>;

  /**
   * @description Send a JSON-RPC request and resolve with its result
   * @param {string} method - JSON-RPC method.
   * @param {unknown} [params] - method params.
   * @param {Object} [options] - timeout and cancellation.
   * @returns {Promise<unknown>} the JSON-RPC `result`.
   * @throws {McpError} on timeout, cancellation, transport failure, or a server
   * JSON-RPC error.
   */
  async request(
    method: string,
    params?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    if (this.closedError) throw this.closedError;
    const id = ++this.counter;
    const key = String(id);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const entry: PendingEntry = {
      resolve: () => undefined,
      reject: () => undefined,
      controller,
    };

    const promise = new Promise<unknown>((resolve, reject) => {
      entry.resolve = (value: unknown) => {
        this.release(key, entry);
        resolve(value);
      };
      entry.reject = (error: unknown) => {
        this.release(key, entry);
        reject(error);
      };
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          controller.abort();
          entry.reject(
            new McpError(
              "MCP_TIMEOUT",
              `MCP request "${method}" timed out after ${timeoutMs}ms`
            )
          );
        }, timeoutMs);
        entry.timer.unref?.();
      }
      if (options.signal) {
        if (options.signal.aborted) {
          entry.reject(cancelled(method));
          return;
        }
        entry.signal = options.signal;
        entry.onAbort = () => {
          controller.abort();
          entry.reject(cancelled(method));
        };
        options.signal.addEventListener("abort", entry.onAbort, {
          once: true,
        });
      }
      this.pending.set(key, entry);
    });

    try {
      await this.send(
        { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
        controller.signal
      );
    } catch (error: unknown) {
      const active = this.pending.get(key);
      if (active) {
        active.reject(
          error instanceof McpError
            ? error
            : new McpError(
                "MCP_CONNECTION_ERROR",
                `MCP request "${method}" could not be sent: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { cause: error }
              )
        );
      }
    }

    return promise;
  }

  /**
   * @description Send a JSON-RPC notification (no response expected)
   * @param {string} method - JSON-RPC method.
   * @param {unknown} [params] - method params.
   * @returns {Promise<void>}
   * @throws {McpError} when the peer is closed or the write fails.
   */
  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closedError) throw this.closedError;
    await this.send({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  /**
   * @description Handle one decoded JSON-RPC message
   * @param {unknown} raw - decoded message.
   * @returns {void}
   */
  protected receive(raw: unknown): void {
    if (this.closedError) return;
    if (!isRecord(raw) || raw.jsonrpc !== "2.0") {
      this.onDiagnostic?.("Ignoring non-JSON-RPC MCP message");
      return;
    }
    const message = raw as Record<string, unknown>;
    const id = message.id;
    const hasMethod = typeof message.method === "string";
    const hasId = id !== undefined && id !== null;
    if (hasMethod && hasId) {
      void this.answerServerRequest(message as unknown as ServerRequest);
      return;
    }
    if (hasMethod) {
      return;
    }
    if (!hasId) return;
    const entry = this.pending.get(String(id));
    if (!entry) {
      this.onDiagnostic?.(
        `Ignoring MCP response for unknown request id "${String(id)}"`
      );
      return;
    }
    const error = message.error as JsonRpcErrorShape | undefined;
    if (error) {
      entry.reject(
        new McpError("MCP_SERVER_ERROR", error.message, {
          rpcCode: error.code,
          ...(error.data !== undefined ? { details: { data: error.data } } : {}),
        })
      );
      return;
    }
    entry.resolve(message.result);
  }

  /**
   * @description Reject every pending request and stop accepting new ones
   * @param {McpError} error - the terminal error.
   * @returns {void}
   */
  protected fail(error: McpError): void {
    if (this.closedError) return;
    this.closedError = error;
    for (const [key, entry] of [...this.pending]) {
      this.release(key, entry);
      entry.reject(error);
    }
  }

  protected get isClosed(): boolean {
    return this.closedError !== undefined;
  }

  protected closeError(): McpError {
    return (
      this.closedError ??
      new McpError("MCP_CONNECTION_ERROR", "MCP connection is closed")
    );
  }

  private async answerServerRequest(
    message: ServerRequest
  ): Promise<void> {
    try {
      if (message.method === "ping") {
        await this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: {},
        });
        return;
      }
      if (message.method === "roots/list") {
        await this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: { roots: [] },
        });
        return;
      }
      await this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32601,
          message: `Unsupported MCP server request "${message.method}"`,
        },
      });
    } catch (error: unknown) {
      this.onDiagnostic?.(
        `Failed to answer MCP server request "${message.method}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private release(key: string, entry: PendingEntry): void {
    if (this.pending.get(key) === entry) this.pending.delete(key);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
  }
}

function cancelled(method: string): McpError {
  return new McpError(
    "MCP_CANCELLED",
    `MCP request "${method}" was cancelled`
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface StdioTransportOptions {
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  closeTimeoutMs?: number;
  defaultTimeoutMs?: number;
  onDiagnostic?: (line: string) => void;
}

/**
 * @description MCP stdio transport over a spawned child process
 * @summary Writes newline-delimited JSON-RPC to stdin and decodes the same
 * framing from stdout; stderr is treated as diagnostics only.
 * @class StdioTransport
 * @extends JsonRpcPeer
 * @category MCP
 */
export class StdioTransport extends JsonRpcPeer {
  private readonly options: StdioTransportOptions;
  private readonly closeTimeoutMs: number;
  private child?: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";

  constructor(options: StdioTransportOptions) {
    super({
      defaultTimeoutMs: options.defaultTimeoutMs,
      onDiagnostic: options.onDiagnostic,
    });
    this.options = options;
    this.closeTimeoutMs =
      options.closeTimeoutMs ?? DEFAULT_MCP_CLOSE_TIMEOUT_MS;
  }

  get diagnostics(): string {
    return this.stderr;
  }

  async start(): Promise<void> {
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env: { ...process.env, ...(this.options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`;
      if (this.stderr.length > 16_384) {
        this.stderr = this.stderr.slice(-16_384);
      }
      this.onDiagnostic?.(chunk.trimEnd());
    });

    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.off("error", onError);
        child.on("error", (error: Error) => {
          if (this.child !== child) return;
          this.fail(
            new McpError(
              "MCP_CONNECTION_ERROR",
              `MCP stdio server failed: ${error.message}`,
              { cause: error }
            )
          );
        });
        child.on("exit", (code, signal) => {
          if (this.child !== child) return;
          this.fail(
            new McpError(
              "MCP_CONNECTION_ERROR",
              `MCP stdio server exited (code ${String(
                code
              )}, signal ${String(signal)})`
            )
          );
        });
        resolve();
      };
      const onError = (error: Error): void => {
        child.off("spawn", onSpawn);
        this.child = undefined;
        reject(
          new McpError(
            "MCP_CONNECTION_ERROR",
            `Failed to start MCP stdio server "${this.options.command}": ${error.message}`,
            { cause: error }
          )
        );
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
  }

  protected async send(message: JsonRpcMessage): Promise<void> {
    const child = this.child;
    if (!child) throw this.closeError();
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.fail(this.closeError());
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // The child may already have closed its stdin.
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The child may have exited between the check and the kill.
        }
        done();
      }, this.closeTimeoutMs);
      timer.unref?.();
      child.once("exit", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  private onData(chunk: string): void {
    this.buffer = `${this.buffer}${chunk}`;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) {
        try {
          this.receive(JSON.parse(line));
        } catch {
          this.onDiagnostic?.(`Ignoring malformed MCP stdio line: ${line}`);
        }
      }
      index = this.buffer.indexOf("\n");
    }
  }
}

export interface HttpTransportOptions {
  url: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  closeTimeoutMs?: number;
  defaultTimeoutMs?: number;
  onDiagnostic?: (line: string) => void;
}

/**
 * @description MCP Streamable HTTP transport
 * @summary POSTs each JSON-RPC message to the endpoint, advertises both JSON
 * and SSE response support, tracks the `Mcp-Session-Id` returned by
 * `initialize`, and decodes either a JSON body or an SSE stream.
 * @class HttpTransport
 * @extends JsonRpcPeer
 * @category MCP
 */
export class HttpTransport extends JsonRpcPeer {
  private readonly options: HttpTransportOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly closeTimeoutMs: number;
  private sessionId?: string;

  constructor(options: HttpTransportOptions) {
    super({
      defaultTimeoutMs: options.defaultTimeoutMs,
      onDiagnostic: options.onDiagnostic,
    });
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.closeTimeoutMs =
      options.closeTimeoutMs ?? DEFAULT_MCP_CLOSE_TIMEOUT_MS;
  }

  get mcpSessionId(): string | undefined {
    return this.sessionId;
  }

  async start(): Promise<void> {
    this.assertFetch();
  }

  protected async send(
    message: JsonRpcMessage,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertFetch();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.options.headers ?? {}),
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        ...(signal ? { signal } : {}),
      });
    } catch (error: unknown) {
      if ((error as { name?: string })?.name === "AbortError") {
        throw new McpError(
          "MCP_CANCELLED",
          "MCP HTTP request was cancelled"
        );
      }
      throw new McpError(
        "MCP_CONNECTION_ERROR",
        `MCP HTTP request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (response.status === 202 || response.status === 204) return;
    if (!response.ok) {
      const detail = await safeText(response);
      throw new McpError(
        "MCP_CONNECTION_ERROR",
        `MCP HTTP server responded ${response.status}${
          detail ? `: ${detail}` : ""
        }`
      );
    }
    if (!response.body) return;
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    const expectedId = (message as { id?: number }).id;
    if (contentType.includes("text/event-stream")) {
      await this.readEventStream(response.body, expectedId);
      return;
    }
    const text = await response.text();
    if (text.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error: unknown) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        "MCP HTTP server returned invalid JSON",
        { cause: error }
      );
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of messages) this.receive(item);
  }

  async close(): Promise<void> {
    this.fail(this.closeError());
    const session = this.sessionId;
    this.sessionId = undefined;
    if (!session) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        this.closeTimeoutMs
      );
      timer.unref?.();
      await this.fetchImpl(this.options.url, {
        method: "DELETE",
        headers: {
          ...(this.options.headers ?? {}),
          "mcp-session-id": session,
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch {
      // Session termination is best-effort; the server may already have closed.
    }
  }

  private async readEventStream(
    body: ReadableStream<Uint8Array>,
    expectedId: number | string | undefined
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    const flush = (): boolean => {
      if (dataLines.length === 0) return false;
      const data = dataLines.join("\n");
      dataLines = [];
      if (data.length === 0 || data === "[DONE]") return false;
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        this.onDiagnostic?.("Ignoring malformed MCP SSE data");
        return false;
      }
      this.receive(message);
      if (expectedId === undefined) return false;
      const record = message as { id?: unknown; result?: unknown; error?: unknown };
      return (
        String(record.id) === String(expectedId) &&
        ("result" in record || "error" in record)
      );
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          flush();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (line.length === 0) {
            if (flush()) {
              try {
                await reader.cancel();
              } catch {
                // The stream may already be closed.
              }
              return;
            }
            continue;
          }
          if (line.startsWith(":")) continue;
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader may already be released or cancelled.
      }
    }
  }

  private assertFetch(): void {
    if (typeof this.fetchImpl !== "function") {
      throw new McpError(
        "MCP_UNSUPPORTED_OPERATION",
        "The MCP HTTP transport requires a fetch implementation"
      );
    }
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.length > 512 ? `${text.slice(0, 512)}...` : text;
  } catch {
    return "";
  }
}

/**
 * @description Create the transport for a resolved server config
 * @param {McpServerConfig} config - resolved stdio or HTTP config.
 * @param {Object} options - shared transport options.
 * @returns {McpTransportLike} a transport ready to `start()`.
 * @function createTransport
 * @category MCP
 */
export function createTransport(
  config: McpServerConfig,
  options: {
    defaultTimeoutMs?: number;
    closeTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    onDiagnostic?: (line: string) => void;
  } = {}
): McpTransportLike {
  if (config.transport === "stdio") {
    const stdio = config as McpStdioServerConfig;
    return new StdioTransport({
      command: stdio.command,
      args: stdio.args,
      env: stdio.env,
      cwd: stdio.cwd,
      defaultTimeoutMs: options.defaultTimeoutMs,
      closeTimeoutMs: stdio.closeTimeoutMs ?? options.closeTimeoutMs,
      onDiagnostic: options.onDiagnostic,
    });
  }
  const http = config as McpHttpServerConfig;
  return new HttpTransport({
    url: http.url,
    headers: http.headers,
    fetchImpl: options.fetchImpl,
    defaultTimeoutMs: options.defaultTimeoutMs,
    closeTimeoutMs: http.closeTimeoutMs ?? options.closeTimeoutMs,
    onDiagnostic: options.onDiagnostic,
  });
}

/**
 * @description Default transport factory used by {@link McpClient}
 * @const defaultTransportFactory
 * @category MCP
 */
export const defaultTransportFactory: McpTransportFactory = (
  config,
  options
) => createTransport(config, options);
