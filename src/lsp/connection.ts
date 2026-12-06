import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { LspError } from "./errors";
import { ignore } from "./async";
import { encodeMessage, MessageDecoder } from "./framing";

export interface LspConnectionSpec {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  maxMessageBytes?: number;
  maxStderrBytes?: number;
  killGraceMs?: number;
}

export type LspServerRequestHandler = (
  method: string,
  params: unknown
) => Promise<unknown>;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const DEFAULT_MAX_MESSAGE_BYTES = 16_000_000;
const DEFAULT_MAX_STDERR_BYTES = 1_000_000;
const DEFAULT_KILL_GRACE_MS = 2_000;

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export class LspConnection {
  private readonly child?: ChildProcessWithoutNullStreams;
  private readonly decoder: MessageDecoder;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly maxStderrBytes: number;
  private readonly killGraceMs: number;
  private nextRequestId = 1;
  private stderr = "";
  private closeReason?: Error;
  private processClosed = false;
  private closedResolve!: () => void;
  readonly closed: Promise<void>;

  constructor(
    private readonly spec: LspConnectionSpec,
    private readonly onServerRequest: LspServerRequestHandler
  ) {
    this.decoder = new MessageDecoder(
      spec.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    );
    this.maxStderrBytes =
      spec.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.killGraceMs = spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.closed = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });
    try {
      this.child = spawn(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error: unknown) {
      this.fail(this.spawnFailure(error));
      this.markClosed();
      return;
    }
    this.wire(this.child);
  }

  get failed(): boolean {
    return this.closeReason !== undefined;
  }

  get stderrTail(): string {
    return this.stderr;
  }

  private wire(child: ChildProcessWithoutNullStreams): void {
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`;
      if (this.stderr.length > this.maxStderrBytes) {
        this.stderr = this.stderr.slice(-this.maxStderrBytes);
      }
    });
    child.stdin.on("error", (error: Error) => {
      this.fail(this.stdinFailure(error));
    });
    child.on("error", (error: Error) => {
      this.fail(this.spawnFailure(error));
      this.markClosed();
    });
    child.on("exit", (code, signal) => {
      if (this.closeReason === undefined) {
        this.closeReason = this.exitFailure(code, signal);
      }
      this.markClosed();
    });
    child.on("close", () => this.markClosed());
  }

  peekNextId(): number {
    return this.nextRequestId;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closeReason !== undefined) {
      return Promise.reject(this.closeReason);
    }
    const id = this.nextRequestId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params }).catch(ignore);
    });
    promise.catch(ignore);
    return promise;
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.write({ jsonrpc: "2.0", method, params });
  }

  cancel(requestId: number): void {
    this.write({
      jsonrpc: "2.0",
      method: "$/cancelRequest",
      params: { id: requestId },
    }).catch(ignore);
  }

  terminate(): void {
    const child = this.child;
    if (!child || this.processClosed) return;
    try {
      child.kill("SIGTERM");
    } catch {
      ignore();
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        ignore();
      }
    }, this.killGraceMs);
    timer.unref?.();
    child.once("exit", () => clearTimeout(timer));
  }

  async waitForExit(signal?: AbortSignal): Promise<void> {
    if (signal === undefined) return this.closed;
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      void this.closed.then(done);
    });
  }

  private write(message: unknown): Promise<void> {
    if (this.closeReason !== undefined) {
      return Promise.reject(this.closeReason);
    }
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(
        this.closeReason ??
          new LspError(
            "LSP_SERVER_EXITED",
            "language server stdin is not writable"
          )
      );
    }
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(encodeMessage(message), (error?: Error | null) => {
        if (error === undefined || error === null) {
          resolve();
          return;
        }
        const failure = this.stdinFailure(error);
        this.fail(failure);
        reject(failure);
      });
    });
  }

  private onStdout(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch (error: unknown) {
      this.fail(asError(error));
      this.terminate();
      return;
    }
    for (const message of messages) this.dispatch(message);
  }

  private dispatch(message: unknown): void {
    if (message === null || typeof message !== "object") return;
    const frame = message as Record<string, unknown>;
    const id = frame.id;
    const method = frame.method;
    if (
      typeof method === "string" &&
      (typeof id === "number" || typeof id === "string")
    ) {
      void this.handleServerRequest(id, method, frame.params).catch(ignore);
      return;
    }
    if (typeof method === "string") return;
    if (typeof id === "number") this.handleResponse(id, frame);
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown
  ): Promise<void> {
    try {
      const result = await this.onServerRequest(method, params);
      await this.write({ jsonrpc: "2.0", id, result });
    } catch (error: unknown) {
      await this.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: asError(error).message },
      });
    }
  }

  private handleResponse(
    id: number,
    frame: Record<string, unknown>
  ): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    const error = frame.error;
    if (error !== null && typeof error === "object") {
      pending.reject(
        this.responseError(
          pending.method,
          error as Record<string, unknown>
        )
      );
      return;
    }
    pending.resolve(frame.result);
  }

  private responseError(
    method: string,
    error: Record<string, unknown>
  ): LspError {
    const code = typeof error.code === "number" ? ` ${error.code}` : "";
    const detail =
      typeof error.message === "string" ? error.message : "no message";
    return new LspError(
      "LSP_SERVER_ERROR",
      `language server rejected ${method} with JSON-RPC error${code}: ${detail}`,
      { details: { rpcCode: error.code } }
    );
  }

  private spawnFailure(error: unknown): LspError {
    return new LspError(
      "LSP_SPAWN_FAILED",
      `language server process failed: ${asError(error).message}`,
      { cause: error }
    );
  }

  private stdinFailure(error: Error): LspError {
    const current = this.closeReason;
    if (current instanceof LspError && (current as any).cause === error) {
      return current;
    }
    return new LspError(
      "LSP_SERVER_EXITED",
      `language server stopped accepting input: ${error.message}`,
      { cause: error }
    );
  }

  private exitFailure(
    code: number | null,
    signal: NodeJS.Signals | null
  ): LspError {
    const tail = this.stderr.trim();
    const suffix = tail.length > 0 ? `; stderr: ${tail}` : "";
    return new LspError(
      "LSP_SERVER_EXITED",
      `language server exited (code ${String(
        code
      )}, signal ${String(signal)})${suffix}`
    );
  }

  private fail(error: Error): void {
    if (this.closeReason === undefined) this.closeReason = error;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const pending of waiting) pending.reject(error);
  }

  private markClosed(): void {
    if (this.processClosed) return;
    this.processClosed = true;
    if (this.closeReason === undefined) {
      this.closeReason = this.exitFailure(null, null);
    }
    this.fail(this.closeReason);
    this.closedResolve();
  }
}
