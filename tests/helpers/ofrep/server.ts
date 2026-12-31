import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export type OfrepMetadata = Record<string, string | number | boolean>;

export type OfrepReason =
  | "STATIC"
  | "TARGETING_MATCH"
  | "SPLIT"
  | "DISABLED"
  | "UNKNOWN";

export interface OfrepSuccessFlagDefinition {
  key: string;
  value: unknown;
  reason?: OfrepReason | string;
  variant?: string;
  metadata?: OfrepMetadata;
  eventStreams?: unknown;
}

export interface OfrepFailureFlagDefinition {
  key: string;
  errorCode: string;
  errorDetails?: string;
  metadata?: OfrepMetadata;
}

export interface OfrepCodeDefaultFlagDefinition {
  key: string;
  variant?: string;
  metadata?: OfrepMetadata;
}

export type OfrepFlagDefinition =
  | OfrepSuccessFlagDefinition
  | OfrepFailureFlagDefinition
  | OfrepCodeDefaultFlagDefinition;

export interface OfrepResponseSpec {
  status?: number;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  contentType?: string;
}

export interface OfrepFailureSpec extends OfrepResponseSpec {
  status: number;
  errorCode?: string;
  errorDetails?: string;
  metadata?: OfrepMetadata;
  key?: string;
}

export interface OfrepAuthConfig {
  header: string;
  expected: string;
  errorDetails?: string;
}

export interface OfrepServerOptions {
  flags?: OfrepFlagDefinition[];
  eventStreams?: unknown[];
  ssePath?: string;
  delayMs?: number;
  omitEtag?: boolean;
  etag?: string;
  auth?: OfrepAuthConfig;
}

export interface RecordedOfrepRequest {
  method: string;
  url: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: IncomingHttpHeaders;
  rawBody: string;
  body: unknown;
  context: Record<string, unknown> | undefined;
}

export interface RecordedSseConnection {
  url: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: IncomingHttpHeaders;
  closed: boolean;
  write(chunk: string): void;
  close(): void;
}

const SINGLE_PREFIX = "/ofrep/v1/evaluate/flags/";
const BULK_PATH = "/ofrep/v1/evaluate/flags";

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isFailureFlag(
  flag: OfrepFlagDefinition
): flag is OfrepFailureFlagDefinition {
  return "errorCode" in flag && typeof flag.errorCode === "string";
}

function isSuccessFlag(
  flag: OfrepFlagDefinition
): flag is OfrepSuccessFlagDefinition {
  return hasOwn(flag, "value");
}

export function serializeOfrepFlag(
  flag: OfrepFlagDefinition
): Record<string, unknown> {
  const base: Record<string, unknown> = { key: flag.key };
  if (isFailureFlag(flag)) {
    return {
      ...base,
      errorCode: flag.errorCode,
      ...(flag.errorDetails !== undefined
        ? { errorDetails: flag.errorDetails }
        : {}),
      ...(flag.metadata ? { metadata: flag.metadata } : {}),
    };
  }
  const successExtras: Record<string, unknown> = {};
  if (flag.variant !== undefined) successExtras.variant = flag.variant;
  if (flag.metadata) successExtras.metadata = flag.metadata;
  if (isSuccessFlag(flag)) {
    if (flag.reason !== undefined) successExtras.reason = flag.reason;
    if (flag.eventStreams !== undefined) {
      successExtras.eventStreams = flag.eventStreams;
    }
    return { ...base, value: flag.value, ...successExtras };
  }
  return { ...base, ...successExtras };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function buildFailureBody(spec: OfrepFailureSpec): unknown {
  if (spec.status === 400) {
    return {
      errorCode: spec.errorCode ?? "INVALID_CONTEXT",
      errorDetails: spec.errorDetails ?? "invalid evaluation context",
      ...(spec.metadata ? { metadata: spec.metadata } : {}),
    };
  }
  if (spec.status === 404) {
    return {
      key: spec.key ?? "unknown",
      errorCode: spec.errorCode ?? "FLAG_NOT_FOUND",
      errorDetails: spec.errorDetails ?? "flag not found",
      ...(spec.metadata ? { metadata: spec.metadata } : {}),
    };
  }
  const defaultDetails: Record<number, string> = {
    401: "unauthorized",
    403: "forbidden",
    429: "rate limit exceeded",
    500: "internal server error",
  };
  return {
    errorDetails:
      spec.errorDetails ?? defaultDetails[spec.status] ?? "request failed",
    ...(spec.metadata ? { metadata: spec.metadata } : {}),
  };
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class OfrepTestServer {
  private readonly flags = new Map<string, OfrepFlagDefinition>();
  private configVersion = 1;
  private etagOverride?: string;
  private queuedResponses: OfrepResponseSpec[] = [];
  private persistentResponse?: OfrepResponseSpec;
  private eventStreamsValue: unknown[];
  private server?: Server;
  private baseUrlValue?: string;
  private readonly auth?: OfrepAuthConfig;

  readonly ssePath: string;
  delayMs: number;
  omitEtag: boolean;
  bulkMetadata?: unknown;
  readonly requests: RecordedOfrepRequest[] = [];
  readonly sseConnections: RecordedSseConnection[] = [];
  readonly responseStatuses: number[] = [];

  constructor(options: OfrepServerOptions = {}) {
    this.ssePath = options.ssePath ?? "/ofrep/v1/events";
    this.delayMs = options.delayMs ?? 0;
    this.omitEtag = options.omitEtag ?? false;
    this.etagOverride = options.etag;
    this.auth = options.auth;
    this.eventStreamsValue = options.eventStreams ?? [];
    for (const flag of options.flags ?? []) {
      this.flags.set(flag.key, { ...flag });
    }
  }

  get baseUrl(): string {
    if (!this.baseUrlValue) {
      throw new Error("OFREP test server is not running");
    }
    return this.baseUrlValue;
  }

  get etag(): string | undefined {
    if (this.omitEtag) return undefined;
    return this.etagOverride ?? `"ofrep-v${this.configVersion}"`;
  }

  get eventStreams(): unknown[] {
    return [...this.eventStreamsValue];
  }

  setFlags(flags: OfrepFlagDefinition[]): void {
    this.flags.clear();
    for (const flag of flags) {
      this.flags.set(flag.key, { ...flag });
    }
    this.bumpConfig();
  }

  setFlag(flag: OfrepFlagDefinition): void {
    this.flags.set(flag.key, { ...flag });
    this.bumpConfig();
  }

  removeFlag(key: string): void {
    if (this.flags.delete(key)) this.bumpConfig();
  }

  setEventStreams(streams: unknown[]): void {
    this.eventStreamsValue = [...streams];
  }

  setEtag(etag: string): void {
    this.etagOverride = etag;
  }

  enqueueResponse(spec: OfrepResponseSpec): void {
    this.queuedResponses.push(spec);
  }

  enqueueFailure(spec: OfrepFailureSpec): void {
    const override: OfrepResponseSpec = {
      ...spec,
      body: undefined,
      rawBody: undefined,
    };
    if (spec.rawBody !== undefined) {
      override.rawBody = spec.rawBody;
    } else if (spec.body !== undefined) {
      override.body = spec.body;
    } else {
      override.body = buildFailureBody(spec);
    }
    this.queuedResponses.push(override);
  }

  setResponseOverride(spec: OfrepResponseSpec | undefined): void {
    this.persistentResponse = spec;
  }

  setFailure(spec: OfrepFailureSpec | undefined): void {
    if (!spec) {
      this.persistentResponse = undefined;
      return;
    }
    const override: OfrepResponseSpec = {
      ...spec,
      body: undefined,
      rawBody: undefined,
    };
    if (spec.rawBody !== undefined) {
      override.rawBody = spec.rawBody;
    } else if (spec.body !== undefined) {
      override.body = spec.body;
    } else {
      override.body = buildFailureBody(spec);
    }
    this.persistentResponse = override;
  }

  clearQueuedResponses(): void {
    this.queuedResponses = [];
  }

  broadcastSse(chunk: string): number {
    let sent = 0;
    for (const connection of this.sseConnections) {
      if (connection.closed) continue;
      connection.write(chunk);
      sent += 1;
    }
    return sent;
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl;
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end(
            JSON.stringify({
              errorDetails:
                error instanceof Error ? error.message : String(error),
            })
          );
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    this.baseUrlValue = `http://127.0.0.1:${address.port}`;
    return this.baseUrlValue;
  }

  async stop(): Promise<void> {
    for (const connection of this.sseConnections) {
      if (!connection.closed) connection.close();
    }
    const server = this.server;
    this.server = undefined;
    this.baseUrlValue = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private bumpConfig(): void {
    this.configVersion += 1;
    this.etagOverride = undefined;
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const url = new URL(rawUrl, "http://127.0.0.1");
    if (method === "GET" && url.pathname === this.ssePath) {
      this.handleSse(req, res, rawUrl, url);
      return;
    }
    const isBulk = method === "POST" && url.pathname === BULK_PATH;
    const isSingle =
      method === "POST" && url.pathname.startsWith(SINGLE_PREFIX);
    if (!isBulk && !isSingle) {
      await this.finish(req, res, {
        status: 404,
        body: { errorDetails: "not found" },
        delayMs: 0,
      });
      return;
    }
    const encodedKey = isSingle
      ? url.pathname.slice(SINGLE_PREFIX.length)
      : undefined;
    await this.handleEvaluation(req, res, rawUrl, url, encodedKey);
  }

  private async handleEvaluation(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
    url: URL,
    encodedKey: string | undefined
  ): Promise<void> {
    const rawBody = await readRequestBody(req);
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      body = undefined;
    }
    const candidate =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { context?: unknown }).context
        : undefined;
    const context =
      candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : undefined;
    this.requests.push({
      method: req.method ?? "POST",
      url: rawUrl,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams),
      headers: req.headers,
      rawBody,
      body,
      context,
    });

    if (this.auth) {
      const supplied = firstHeader(
        req.headers[this.auth.header.toLowerCase()]
      );
      if (supplied !== this.auth.expected) {
        await this.finish(req, res, {
          status: 401,
          body: {
            errorDetails: this.auth.errorDetails ?? "unauthorized",
            metadata: { auth: "test-server" },
          },
        });
        return;
      }
    }

    if (!context) {
      await this.finish(req, res, {
        status: 400,
        body: {
          errorCode: "INVALID_CONTEXT",
          errorDetails: "evaluation request must include a context object",
        },
      });
      return;
    }

    const override = this.queuedResponses.shift() ?? this.persistentResponse;
    if (override) {
      await this.finish(req, res, override);
      return;
    }

    if (encodedKey !== undefined) {
      const key = decodeURIComponent(encodedKey);
      const definition = this.flags.get(key);
      if (!definition) {
        await this.finish(req, res, {
          status: 404,
          body: {
            key,
            errorCode: "FLAG_NOT_FOUND",
            errorDetails: `flag '${key}' not found`,
            metadata: { server: "ofrep-0.4-test-server" },
          },
        });
        return;
      }
      await this.finish(req, res, {
        status: 200,
        body: serializeOfrepFlag(definition),
      });
      return;
    }

    const etag = this.etag;
    const ifNoneMatch = firstHeader(req.headers["if-none-match"]);
    if (etag && ifNoneMatch === etag) {
      await this.finish(req, res, {
        status: 304,
        headers: { ETag: etag },
      });
      return;
    }
    const payload: Record<string, unknown> = {
      flags: [...this.flags.values()].map(serializeOfrepFlag),
    };
    if (this.eventStreamsValue.length > 0) {
      payload.eventStreams = this.eventStreamsValue;
    }
    if (this.bulkMetadata !== undefined) {
      payload.metadata = this.bulkMetadata;
    }
    await this.finish(req, res, {
      status: 200,
      body: payload,
      ...(etag ? { headers: { ETag: etag } } : {}),
    });
  }

  private handleSse(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
    url: URL
  ): void {
    const connection: RecordedSseConnection = {
      url: rawUrl,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams),
      headers: req.headers,
      closed: false,
      write: (chunk: string) => {
        if (connection.closed || res.writableEnded || res.destroyed) return;
        res.write(chunk);
      },
      close: () => {
        if (connection.closed) return;
        connection.closed = true;
        if (!res.writableEnded) res.end();
      },
    };
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    this.sseConnections.push(connection);
    req.on("close", () => {
      connection.closed = true;
    });
    res.on("close", () => {
      connection.closed = true;
    });
    req.on("error", () => {
      connection.closed = true;
    });
  }

  private pause(ms: number, res: ServerResponse): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (aborted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.off("close", onClose);
        resolve(aborted);
      };
      const onClose = (): void => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      res.once("close", onClose);
    });
  }

  private async finish(
    _req: IncomingMessage,
    res: ServerResponse,
    spec: OfrepResponseSpec
  ): Promise<void> {
    const delay = spec.delayMs ?? this.delayMs;
    if (delay > 0) {
      const aborted = await this.pause(delay, res);
      if (aborted || res.destroyed || res.writableEnded) return;
    }
    if (res.destroyed || res.writableEnded) return;
    const status = spec.status ?? 200;
    this.responseStatuses.push(status);
    const headers: Record<string, string> = { ...(spec.headers ?? {}) };
    const hasBody = spec.rawBody !== undefined || spec.body !== undefined;
    const noBodyStatus = status === 204 || status === 304;
    const hasContentType = Object.keys(headers).some(
      (key) => key.toLowerCase() === "content-type"
    );
    if (hasBody && !noBodyStatus && !hasContentType) {
      headers["Content-Type"] = spec.contentType ?? "application/json";
    }
    res.writeHead(status, headers);
    if (noBodyStatus) {
      res.end();
      return;
    }
    if (spec.rawBody !== undefined) {
      res.end(spec.rawBody);
      return;
    }
    if (spec.body !== undefined) {
      res.end(JSON.stringify(spec.body));
      return;
    }
    res.end();
  }
}
