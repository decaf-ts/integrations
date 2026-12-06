import { LspError } from "./errors";
import { abortable, throwIfAborted } from "./async";
import { assertProviderId } from "./names";
import { canonicalizeWorkspace, readHostSource } from "./host";
import type { HostWorkspace } from "./host";
import { LspInstance } from "./instance";
import type { LspProvider, LspProviderQuery, LspQueryResult, LspServerConfig } from "./types";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_MAX_MESSAGE_BYTES = 16_000_000;
const DEFAULT_MAX_STDERR_BYTES = 1_000_000;
const DEFAULT_MAX_DOCUMENT_BYTES = 4_000_000;

interface ResolvedConfig {
  serverName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  extensionToLanguage: Record<string, string>;
  initializationOptions: unknown;
  configuration: unknown;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  shutdownTimeoutMs: number;
  killGraceMs: number;
  maxMessageBytes: number;
  maxStderrBytes: number;
  maxDocumentBytes: number;
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new LspError(
      "LSP_CONFIGURATION_ERROR",
      `LSP server ${name} must be a positive integer, got ${String(value)}`
    );
  }
  return value;
}

function resolveConfig(config: LspServerConfig): ResolvedConfig {
  if (config.transport !== "stdio") {
    throw new LspError(
      "LSP_CONFIGURATION_ERROR",
      `LSP server "${config.serverName}" has unsupported transport "${String(
        config.transport
      )}"`
    );
  }
  const serverName = assertProviderId(config.serverName);
  if (typeof config.command !== "string" || config.command.trim().length === 0) {
    throw new LspError(
      "LSP_CONFIGURATION_ERROR",
      `LSP server "${serverName}" requires a non-empty command`
    );
  }
  const extensions = config.extensionToLanguage;
  if (
    !extensions ||
    typeof extensions !== "object" ||
    Object.keys(extensions).length === 0
  ) {
    throw new LspError(
      "LSP_INVALID_PROVIDER",
      `LSP server "${serverName}" requires a non-empty extensionToLanguage map`
    );
  }
  return {
    serverName,
    command: config.command,
    args: [...(config.args ?? [])],
    env: { ...(config.env ?? {}) },
    extensionToLanguage: { ...extensions },
    initializationOptions: config.initializationOptions ?? null,
    configuration: config.configuration ?? null,
    requestTimeoutMs: positiveInteger(
      config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs"
    ),
    startupTimeoutMs: positiveInteger(
      config.startupTimeoutMs,
      DEFAULT_STARTUP_TIMEOUT_MS,
      "startupTimeoutMs"
    ),
    shutdownTimeoutMs: positiveInteger(
      config.shutdownTimeoutMs,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      "shutdownTimeoutMs"
    ),
    killGraceMs: positiveInteger(
      config.killGraceMs,
      DEFAULT_KILL_GRACE_MS,
      "killGraceMs"
    ),
    maxMessageBytes: positiveInteger(
      config.maxMessageBytes,
      DEFAULT_MAX_MESSAGE_BYTES,
      "maxMessageBytes"
    ),
    maxStderrBytes: positiveInteger(
      config.maxStderrBytes,
      DEFAULT_MAX_STDERR_BYTES,
      "maxStderrBytes"
    ),
    maxDocumentBytes: positiveInteger(
      config.maxDocumentBytes,
      DEFAULT_MAX_DOCUMENT_BYTES,
      "maxDocumentBytes"
    ),
  };
}

interface FusedSignal {
  signal: AbortSignal;
  dispose(): void;
}

export class LspStdioProvider implements LspProvider {
  readonly id: string;
  readonly extensionToLanguage: Readonly<Record<string, string>>;
  private readonly config: ResolvedConfig;
  private readonly instances = new Map<string, LspInstance>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly lifetime = new AbortController();
  private disposed = false;

  constructor(config: LspServerConfig) {
    this.config = resolveConfig(config);
    this.id = this.config.serverName;
    this.extensionToLanguage = this.config.extensionToLanguage;
  }

  private fuse(signal?: AbortSignal): FusedSignal {
    if (signal === undefined) {
      return { signal: this.lifetime.signal, dispose: () => undefined };
    }
    if (signal.aborted) {
      return { signal, dispose: () => undefined };
    }
    const controller = new AbortController();
    const onCaller = (): void => controller.abort(signal.reason);
    const onLifetime = (): void =>
      controller.abort(this.lifetime.signal.reason);
    signal.addEventListener("abort", onCaller, { once: true });
    this.lifetime.signal.addEventListener("abort", onLifetime, { once: true });
    return {
      signal: controller.signal,
      dispose: () => {
        signal.removeEventListener("abort", onCaller);
        this.lifetime.signal.removeEventListener("abort", onLifetime);
      },
    };
  }

  async query(
    request: LspProviderQuery,
    signal?: AbortSignal
  ): Promise<LspQueryResult> {
    if (this.disposed) {
      throw new LspError("LSP_DISPOSED", "LSP provider was disposed");
    }
    throwIfAborted(signal);
    const fused = this.fuse(signal);
    try {
      const workspace = await canonicalizeWorkspace(
        request.workspaceRoot,
        fused.signal
      );
      return await this.enqueue(workspace.path, fused.signal, async () => {
        throwIfAborted(fused.signal);
        const source = await readHostSource(
          request.filePath,
          workspace,
          this.config.maxDocumentBytes,
          fused.signal
        );
        throwIfAborted(fused.signal);
        const instance = await this.instanceFor(workspace);
        return instance.query(request, source, fused.signal);
      });
    } finally {
      fused.dispose();
    }
  }

  private enqueue<T>(
    key: string,
    signal: AbortSignal,
    run: () => Promise<T>
  ): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = abortable(previous, signal).then(run);
    const tail = previous
      .then(() => result)
      .then(
        () => undefined,
        () => undefined
      );
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return result;
  }

  private async instanceFor(workspace: HostWorkspace): Promise<LspInstance> {
    if (this.disposed) {
      throw new LspError("LSP_DISPOSED", "LSP provider was disposed");
    }
    const key = workspace.path;
    const existing = this.instances.get(key);
    if (existing !== undefined) {
      if (!existing.dead) return existing;
      await existing.dispose();
      this.instances.delete(key);
    }
    const created = this.createInstance(workspace);
    this.instances.set(key, created);
    return created;
  }

  private createInstance(workspace: HostWorkspace): LspInstance {
    return new LspInstance({
      command: this.config.command,
      args: this.config.args,
      cwd: workspace.path,
      env: this.config.env,
      maxMessageBytes: this.config.maxMessageBytes,
      maxStderrBytes: this.config.maxStderrBytes,
      killGraceMs: this.config.killGraceMs,
      workspaceUri: workspace.fileUrl,
      initializationOptions: this.config.initializationOptions,
      configuration: this.config.configuration,
      requestTimeoutMs: this.config.requestTimeoutMs,
      startupTimeoutMs: this.config.startupTimeoutMs,
      shutdownTimeoutMs: this.config.shutdownTimeoutMs,
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.lifetime.abort(
      new LspError("LSP_DISPOSED", "LSP provider was disposed")
    );
    const instances = [...this.instances.values()];
    const queues = [...this.queues.values()];
    this.instances.clear();
    await Promise.allSettled([
      ...instances.map((instance) => instance.dispose()),
      ...queues,
    ]);
    this.queues.clear();
  }
}
