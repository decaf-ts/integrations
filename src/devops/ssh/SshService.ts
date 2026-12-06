/**
 * @module integrations/devops/ssh/service
 * @summary Generic SSH command execution service over the optional `ssh2` client.
 * @description Connects to a remote host with password or private-key auth,
 * runs a single non-interactive command, and returns its captured streams and
 * exit code with bounded output and timeout. `ssh2` is an optional dependency
 * resolved through a dynamic import (mirroring the SFTP adapter), so builds in
 * which it is absent still type-check and fail with a typed error only when an
 * SSH connection is actually attempted.
 */
import { DEFAULT_MAX_OUTPUT_BYTES } from "./constants";
import { sshError } from "./errors";

/** Authentication and connection settings for {@link SshService}. */
export interface SshServiceConfig {
  /** Remote host name or address (required). */
  host: string;
  /** Remote SSH port (default 22). */
  port?: number;
  /** SSH account name (required). */
  username: string;
  /** Password authentication material. */
  password?: string;
  /** Private key material (PEM/OpenSSH) for public-key authentication. */
  privateKey?: string | Buffer;
  /** Passphrase protecting the private key. */
  passphrase?: string;
  /** Connection/ready timeout in milliseconds (default 15000). */
  readyTimeoutMs?: number;
  /** Keepalive interval in milliseconds (default 0 = disabled). */
  keepaliveIntervalMs?: number;
  /** Expected SHA-256 host key fingerprint (hex, colons optional). Enables strict host-key checking. */
  hostFingerprint?: string;
}

/** Per-command execution options. */
export interface SshExecOptions {
  /** Working directory; prefixed as a quoted `cd` before the command. */
  cwd?: string;
  /** Extra environment variables exported for the remote command. */
  env?: Record<string, string>;
  /** Command timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Maximum bytes captured per stream (default {@link DEFAULT_MAX_OUTPUT_BYTES}). */
  maxOutputBytes?: number;
  /** Character encoding for the captured streams (default `utf8`). */
  encoding?: BufferEncoding;
}

/** Outcome of a remote command execution. */
export interface SshExecResult {
  /** Captured standard output. */
  stdout: string;
  /** Captured standard error. */
  stderr: string;
  /** Process exit code, or `null` when terminated by a signal. */
  code: number | null;
  /** Terminating signal, when the process was signalled. */
  signal?: string;
  /** `true` when either stream exceeded {@link SshExecOptions.maxOutputBytes}. */
  truncated: boolean;
}

/** Minimal structural view of the `ssh2` client used here. */
interface SshClientLike {
  connect(config: Record<string, unknown>): void;
  on(event: string, listener: (...args: any[]) => void): SshClientLike;
  exec(
    command: string,
    options: Record<string, unknown>,
    callback: (err: Error | null, stream: SshStreamLike | undefined) => void
  ): void;
  end(): void;
  destroy?(): void;
}

/** Minimal structural view of an `ssh2` exec stream. */
interface SshStreamLike {
  on(event: "data", listener: (chunk: Buffer | string) => void): SshStreamLike;
  on(event: "close", listener: (code: number | null, signal?: string) => void): SshStreamLike;
  stderr?: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    on(event: "close", listener: (...args: unknown[]) => void): unknown;
  };
  close?(): void;
  destroy?(): void;
}

/** Caps a buffered stream: appends until the byte limit, then flags truncation. */
class BoundedBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer | string): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.size >= this.limit) {
      this.truncated = true;
      return;
    }
    const room = this.limit - this.size;
    if (buffer.length > room) {
      this.chunks.push(buffer.subarray(0, room));
      this.size = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(buffer);
    this.size += buffer.length;
  }

  toString(encoding: BufferEncoding): string {
    return Buffer.concat(this.chunks).toString(encoding);
  }
}

/** Shell-quotes a single argument for a POSIX shell (single-quote wrapping). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Ensures a value is a non-empty string. */
function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw sshError(
      `SSH service requires '${field}'`,
      "SSH_CONFIG_REQUIRED",
      { field }
    );
  }
  return value.trim();
}

/**
 * One-shot SSH command client.
 *
 * @example
 * ```ts
 * const ssh = new SshService({ host, username, privateKey });
 * const { stdout, code } = await ssh.execute("uname -a");
 * ```
 */
export class SshService {
  private readonly config: SshServiceConfig;
  private client?: SshClientLike;
  private connecting?: Promise<SshClientLike>;

  constructor(config: SshServiceConfig) {
    requiredString(config?.host, "host");
    requiredString(config?.username, "username");
    this.config = { port: 22, ...config };
  }

  /** Opens the SSH connection (idempotent) and resolves once the client is ready. */
  async connect(): Promise<SshClientLike> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = this.open();
    try {
      this.client = await this.connecting;
      return this.client;
    } finally {
      this.connecting = undefined;
    }
  }

  /** Performs the underlying `ssh2` connection with bounded readiness. */
  private async open(): Promise<SshClientLike> {
    let ClientCtor: new () => SshClientLike;
    try {
      const module = await import("ssh2");
      ClientCtor = module.Client as unknown as new () => SshClientLike;
    } catch {
      throw sshError(
        "ssh2 package not installed; run npm install ssh2",
        "SSH_DRIVER_MISSING"
      );
    }
    const client = new ClientCtor();
    const readyTimeout = Math.max(
      1,
      Math.floor(this.config.readyTimeoutMs ?? 15_000)
    );
    const fingerprint = this.config.hostFingerprint?.replace(/[^a-fA-F0-9]/g, "");
    const connectConfig: Record<string, unknown> = {
      host: this.config.host,
      port: this.config.port ?? 22,
      username: this.config.username,
      password: this.config.password,
      privateKey: this.config.privateKey,
      passphrase: this.config.passphrase,
      readyTimeout,
    };
    if (this.config.keepaliveIntervalMs) {
      connectConfig.keepaliveInterval = this.config.keepaliveIntervalMs;
    }
    if (fingerprint) {
      connectConfig.hostHash = "sha256";
      connectConfig.hostVerifier = (hashedKey: string) =>
        hashedKey.replace(/[^a-fA-F0-9]/g, "").toLowerCase() ===
        fingerprint.toLowerCase();
    }
    return new Promise<SshClientLike>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        try {
          client.end();
        } catch {
          /* ignore teardown errors */
        }
        reject(
          sshError(
            `SSH connection to ${this.config.host}:${this.config.port ?? 22} failed: ${error.message}`,
            "SSH_CONNECTION_FAILED",
            { host: this.config.host }
          )
        );
      };
      client.on("error", fail);
      client.on("ready", () => {
        if (settled) return;
        settled = true;
        resolve(client);
      });
      client.on("close", () => {
        this.client = undefined;
      });
      if (
        !this.config.password &&
        !this.config.privateKey
      ) {
        fail(new Error("no password or private key was configured"));
        return;
      }
      try {
        client.connect(connectConfig);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Executes one remote command, connecting first when necessary. */
  async exec(command: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    const text = requiredString(command, "command");
    const client = await this.connect();
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 30_000));
    const limit = Math.max(
      1,
      Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)
    );
    const encoding = options.encoding ?? "utf8";
    const stdout = new BoundedBuffer(limit);
    const stderr = new BoundedBuffer(limit);
    const env: Record<string, string> = { ...(options.env ?? {}) };
    const commandText = options.cwd
      ? `cd -- ${shellQuote(options.cwd)} && ${text}`
      : text;
    return new Promise<SshExecResult>((resolve, reject) => {
      let settled = false;
      const timer: { current?: ReturnType<typeof setTimeout> } = {};
      const finish = (result?: SshExecResult, error?: Error) => {
        if (settled) return;
        settled = true;
        if (timer.current) clearTimeout(timer.current);
        if (error) reject(error);
        else resolve(result as SshExecResult);
      };
      timer.current = setTimeout(() => {
        finish(
          undefined,
          sshError(
            `SSH command timed out after ${timeoutMs}ms`,
            "SSH_TIMEOUT",
            { timeoutMs }
          )
        );
      }, timeoutMs);
      if (typeof timer.current.unref === "function") timer.current.unref();
      client.exec(commandText, { env }, (error, stream) => {
        if (error || !stream) {
          finish(
            undefined,
            sshError(
              `SSH command failed to start: ${error?.message ?? "no stream"}`,
              "SSH_COMMAND_FAILED"
            )
          );
          return;
        }
        stream.on("data", (chunk: Buffer | string) => stdout.push(chunk));
        stream.stderr?.on("data", (chunk: Buffer | string) => stderr.push(chunk));
        stream.on("close", (code: number | null, signal?: string) => {
          finish({
            stdout: stdout.toString(encoding),
            stderr: stderr.toString(encoding),
            code: code ?? null,
            signal: signal || undefined,
            truncated: stdout.truncated || stderr.truncated,
          });
        });
      });
    });
  }

  /** Connects, executes the command, and always closes the connection. */
  async execute(command: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    try {
      await this.connect();
      return await this.exec(command, options);
    } finally {
      await this.close();
    }
  }

  /** Closes the SSH connection, if open. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    try {
      client.end();
    } catch {
      /* ignore teardown errors */
    }
  }
}
