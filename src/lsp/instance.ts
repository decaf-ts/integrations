import { LspConnection, type LspConnectionSpec } from "./connection";
import { LspError } from "./errors";
import {
  abortable,
  delay,
  ignore,
  throwIfAborted,
  withTimeout,
} from "./async";
import {
  initializeCapabilities,
  negotiatePositionEncoding,
  normalizeHover,
  normalizeLocations,
  requestMethod,
  supportsOperation,
  supportsTransientOpen,
} from "./translate";
import type { WireServerCapabilities } from "./protocol";
import type {
  LspOperation,
  LspProviderQuery,
  LspQueryResult,
  LspSource,
} from "./types";

export interface LspInstanceSpec extends LspConnectionSpec {
  workspaceUri: string;
  initializationOptions?: unknown;
  configuration?: unknown;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  shutdownTimeoutMs: number;
}

const LIFECYCLE_NOOP_METHODS = new Set<string>([
  "window/workDoneProgress/create",
  "client/registerCapability",
  "client/unregisterCapability",
]);

const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ["utf-16"] },
  workspace: { workspaceFolders: true, configuration: true },
  textDocument: {
    synchronization: { dynamicRegistration: false },
    hover: { contentFormat: ["markdown", "plaintext"] },
    definition: { linkSupport: true },
    implementation: { linkSupport: true },
    references: {},
  },
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class LspInstance {
  private readonly connection: LspConnection;
  private capabilities?: WireServerCapabilities;
  private readonly ready: Promise<void>;
  private disposed = false;
  private processClosed = false;
  private teardown?: Promise<void>;

  constructor(private readonly spec: LspInstanceSpec) {
    this.connection = new LspConnection(spec, (method, params) =>
      this.answerServerRequest(method, params)
    );
    this.ready = this.initialize();
    this.ready.catch(ignore);
    void this.connection.closed.then(() => {
      this.processClosed = true;
    });
  }

  get dead(): boolean {
    return this.processClosed || this.disposed || this.connection.failed;
  }

  get workspaceUri(): string {
    return this.spec.workspaceUri;
  }

  private async initialize(): Promise<void> {
    try {
      const request = this.connection.request("initialize", {
        processId: null,
        rootUri: this.spec.workspaceUri,
        workspaceFolders: [
          { uri: this.spec.workspaceUri, name: "workspace" },
        ],
        capabilities: CLIENT_CAPABILITIES,
        initializationOptions: this.spec.initializationOptions ?? null,
      });
      const result = await withTimeout(
        request,
        this.spec.startupTimeoutMs,
        `LSP initialize timed out after ${this.spec.startupTimeoutMs}ms`
      );
      const capabilities = initializeCapabilities(result);
      negotiatePositionEncoding(capabilities.positionEncoding);
      this.capabilities = capabilities;
      await this.connection.notify("initialized", {});
    } catch (error: unknown) {
      void this.dispose();
      if (error instanceof LspError) throw error;
      throw new LspError(
        "LSP_MALFORMED_RESPONSE",
        `LSP initialize failed: ${describe(error)}`,
        { cause: error }
      );
    }
  }

  async query(
    request: LspProviderQuery,
    source: LspSource,
    signal?: AbortSignal
  ): Promise<LspQueryResult> {
    if (this.disposed) {
      throw new LspError("LSP_DISPOSED", "LSP instance was disposed");
    }
    throwIfAborted(signal);
    try {
      await abortable(this.ready, signal);
    } catch (error: unknown) {
      if (!this.dead) await this.startTeardown();
      throw error;
    }
    const capabilities = this.capabilities as WireServerCapabilities;
    if (!supportsOperation(capabilities, request.operation)) {
      throw new LspError(
        "LSP_UNSUPPORTED_OPERATION",
        `server does not support ${request.operation}`
      );
    }
    if (!supportsTransientOpen(capabilities.textDocumentSync)) {
      throw new LspError(
        "LSP_UNSUPPORTED_OPERATION",
        "server does not support the transient textDocument/didOpen this host requires"
      );
    }

    const uri = source.fileUrl;
    let opened = false;
    try {
      throwIfAborted(signal);
      await abortable(
        this.connection.notify("textDocument/didOpen", {
          textDocument: {
            uri,
            languageId: request.languageId,
            version: 1,
            text: source.text,
          },
        }),
        signal
      );
      opened = true;
      const payload = await this.sendNavigation(request, uri, signal);
      return this.normalize(request.operation, payload);
    } finally {
      if (opened && !this.dead) {
        try {
          await this.connection.notify("textDocument/didClose", {
            textDocument: { uri },
          });
        } catch {
          void this.dispose();
        }
      }
    }
  }

  private async sendNavigation(
    request: LspProviderQuery,
    uri: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    const params = {
      textDocument: { uri },
      position: {
        line: request.position.line,
        character: request.position.character,
      },
      ...(request.operation === "findReferences"
        ? { context: { includeDeclaration: true } }
        : {}),
    };
    const requestId = this.connection.peekNextId();
    const send = this.connection.request(
      requestMethod(request.operation),
      params
    );
    try {
      return await abortable(
        withTimeout(
          send,
          this.spec.requestTimeoutMs,
          `LSP ${request.operation} timed out after ${this.spec.requestTimeoutMs}ms`
        ),
        signal
      );
    } catch (error: unknown) {
      this.connection.cancel(requestId);
      if (
        signal?.aborted ||
        (error instanceof LspError && error.lspCode === "LSP_TIMEOUT")
      ) {
        void this.dispose();
      }
      throw error;
    }
  }

  private normalize(
    operation: LspOperation,
    payload: unknown
  ): LspQueryResult {
    if (operation === "hover") {
      return { kind: "hover", hover: normalizeHover(payload) };
    }
    return {
      kind: "locations",
      locations: normalizeLocations(payload),
      resolvedWorkspaceUri: this.spec.workspaceUri,
    };
  }

  private answerServerRequest(
    method: string,
    params: unknown
  ): Promise<unknown> {
    if (method === "workspace/configuration") {
      const record = params as { items?: unknown[] } | null;
      const items = Array.isArray(record?.items) ? record.items : [];
      return Promise.resolve(items.map(() => this.spec.configuration ?? null));
    }
    if (LIFECYCLE_NOOP_METHODS.has(method)) {
      return Promise.resolve(null);
    }
    if (method === "workspace/applyEdit") {
      return Promise.reject(
        new Error("workspace/applyEdit is not permitted by this host")
      );
    }
    return Promise.reject(
      new Error(`unsupported server request: ${method}`)
    );
  }

  async dispose(): Promise<void> {
    return this.startTeardown();
  }

  private startTeardown(): Promise<void> {
    this.disposed = true;
    this.teardown ??= this.tearDown();
    return this.teardown;
  }

  private async tearDown(): Promise<void> {
    if (!this.processClosed) {
      try {
        const shutdown = this.connection.request("shutdown", null);
        await withTimeout(
          shutdown,
          this.spec.shutdownTimeoutMs,
          "LSP shutdown timed out"
        );
      } catch {
        ignore();
      }
      try {
        await this.connection.notify("exit", null);
      } catch {
        ignore();
      }
      const graceful = await Promise.race([
        this.connection.closed.then(() => true),
        delay(this.spec.killGraceMs ?? 2_000).then(() => false),
      ]);
      if (!graceful) this.connection.terminate();
    }
    this.connection.terminate();
    await Promise.race([
      this.connection.closed,
      delay(this.spec.shutdownTimeoutMs + (this.spec.killGraceMs ?? 2_000)),
    ]);
  }
}
