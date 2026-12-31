/**
 * @module integrations/feature-flags/OfrepEventStreams
 * @summary OFREP SSE event-stream parsing, URL validation, and reconnecting stream client.
 * @description Implements the OFREP `eventStreams` contract without an
 * `EventSource` dependency, including origin policy checks, Last-Event-ID
 * resume, inactivity close, and exponential reconnect backoff.
 */
/** Default SSE inactivity timeout in seconds before the stream is closed. */
export const OFREP_SSE_INACTIVITY_DELAY_SEC = 120;
/** Default reconnection delay in milliseconds. */
export const OFREP_SSE_DEFAULT_RECONNECT_DELAY_MS = 1_000;
/** Maximum reconnection backoff delay in milliseconds. */
export const OFREP_SSE_MAX_RECONNECT_DELAY_MS = 30_000;

/** One raw `eventStreams` entry from an OFREP configuration response. */
export interface OfrepEventStreamEndpoint {
  /** Stream type; only `"sse"` is supported. */
  type?: unknown;
  /** Absolute stream URL, when supplied directly. */
  url?: unknown;
  /** Structured endpoint with an origin and request URI. */
  endpoint?: {
    origin?: unknown;
    requestUri?: unknown;
  } | null;
  /** Requested inactivity close delay in seconds. */
  inactivityDelaySec?: unknown;
}

/** Normalized SSE connection descriptor. */
export interface OfrepEventStreamConnection {
  /** Stream transport type. */
  type: "sse";
  /** Absolute HTTP(S) URL of the stream. */
  url: string;
  /** Inactivity timeout in seconds. */
  inactivityDelaySec: number;
}

/** Options controlling OFREP event-stream parsing. */
export interface OfrepEventStreamParseOptions {
  /** Additional origins explicitly allowed in addition to the base URL origin. */
  allowedOrigins?: string[];
}

/** Parsed `refetchEvaluation` OFREP event. */
export interface OfrepRefetchEvent {
  /** Event type discriminator. */
  type: "refetchEvaluation";
  /** Optional entity tag from the event payload. */
  etag?: string;
  /** Optional last-modified marker from the event payload. */
  lastModified?: string | number;
}

/** One parsed Server-Sent Events frame. */
export interface OfrepSseFrame {
  /** Event id, used for Last-Event-ID resume. */
  id?: string;
  /** Event name, when supplied. */
  event?: string;
  /** Joined `data:` payload. */
  data: string;
  /** Server-requested retry delay in milliseconds. */
  retry?: number;
}

/** Custom parser converting raw SSE data into an OFREP payload. */
export type OfrepSsePayloadParser = (
  rawData: string,
  stream: OfrepEventStreamConnection
) => unknown;

/** Options for {@link OfrepEventStreamClient}. */
export interface OfrepEventStreamClientOptions {
  /** Fetch implementation; defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /** Additional request headers; sensitive headers are stripped cross-origin. */
  headers?: Record<string, string>;
  /** Base OFREP URL whose origin is trusted for stream connections. */
  baseUrl?: string;
  /** Additional operator-approved stream origins. */
  allowedOrigins?: string[];
  /** Callback invoked for each parsed `refetchEvaluation` event. */
  onRefetch: (
    event: OfrepRefetchEvent,
    stream: OfrepEventStreamConnection
  ) => void | Promise<void>;
  /** Callback invoked when a previously connected stream reconnects. */
  onReconnect?: (
    stream: OfrepEventStreamConnection
  ) => void | Promise<void>;
  /** Callback invoked on connection, parsing, or callback errors. */
  onError?: (error: unknown) => void;
  /** Custom payload parser; defaults to JSON parsing. */
  parseEventData?: OfrepSsePayloadParser;
  /** Overrides each stream's inactivity timeout in seconds. */
  inactivityDelaySec?: number;
  /** Whether to automatically reconnect dropped streams. Defaults to `true`. */
  reconnect?: boolean;
  /** Base reconnect delay in milliseconds. */
  reconnectDelayMs?: number;
  /** Maximum reconnect backoff delay in milliseconds. */
  maxReconnectDelayMs?: number;
  /** Predicate that stops reconnection for a stream that is permanently closed. */
  isStreamClosed?: (
    stream: OfrepEventStreamConnection
  ) => boolean;
  /** Callback invoked when a stream is closed due to inactivity. */
  onInactivity?: (stream: OfrepEventStreamConnection) => void;
}

interface StreamConnectionState {
  stream: OfrepEventStreamConnection;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  attempt: number;
  connectedOnce: boolean;
  lastEventId?: string;
  closed: boolean;
}

interface StreamChunk {
  done: boolean;
  value?: Uint8Array | string;
}

interface StreamReaderLike {
  read(): Promise<StreamChunk>;
  releaseLock?(): void;
  cancel?(): Promise<unknown> | void;
}

interface StreamBodyLike {
  getReader?: () => StreamReaderLike;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
}

const SENSITIVE_HEADER =
  /(^|[-_])(authorization|cookie|token|secret|password|passwd|credential|credentials|signature|key|session)s?($|[-_])/i;

function parseHttpUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function originOf(url: string): string | undefined {
  return parseHttpUrl(url)?.origin;
}

function allowedOriginSet(
  baseUrl?: string,
  allowedOrigins?: string[]
): Set<string> {
  const allowed = new Set<string>();
  const baseOrigin = originOf(baseUrl ?? "");
  if (baseOrigin) allowed.add(baseOrigin);
  for (const candidate of allowedOrigins ?? []) {
    const origin = originOf(candidate);
    if (origin) allowed.add(origin);
  }
  return allowed;
}

/**
 * Checks that an OFREP event-stream URL uses HTTP(S) and belongs to the
 * configured base origin or an explicit operator allowlist.
 *
 * @param url - Candidate stream URL.
 * @param baseUrl - Base OFREP URL whose origin is trusted.
 * @param allowedOrigins - Additional allowed origins.
 * @returns `true` when the URL is an allowed HTTP(S) origin.
 */
export function isAllowedOfrepEventStreamUrl(
  url: string,
  baseUrl?: string,
  allowedOrigins?: string[]
): boolean {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  const allowed = allowedOriginSet(baseUrl, allowedOrigins);
  return allowed.size > 0 && allowed.has(parsed.origin);
}

function resolveStreamUrl(
  entry: OfrepEventStreamEndpoint,
  baseUrl?: string
): string | undefined {
  if (typeof entry.url === "string" && entry.url.length > 0) {
    return entry.url;
  }
  const endpoint = entry.endpoint;
  if (
    endpoint &&
    typeof endpoint === "object" &&
    typeof endpoint.requestUri === "string" &&
    endpoint.requestUri.length > 0
  ) {
    const origin =
      typeof endpoint.origin === "string" && endpoint.origin.length > 0
        ? endpoint.origin
        : baseUrl
          ? originOf(baseUrl)
          : undefined;
    if (!origin) return undefined;
    const requestUri = endpoint.requestUri;
    return `${origin.replace(/\/$/, "")}${
      requestUri.startsWith("/") ? requestUri : `/${requestUri}`
    }`;
  }
  return undefined;
}

function normalizeInactivityDelay(value: unknown): number | undefined {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 1
  ) {
    return Math.floor(value);
  }
  if (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 1
  ) {
    return Math.floor(Number(value));
  }
  return undefined;
}

/**
 * Parses OFREP 0.4 `eventStreams` entries into SSE connection descriptors.
 *
 * Unknown stream types, malformed entries, non-HTTP(S) URLs and cross-origin
 * URLs outside the configured base origin/operator allowlist are ignored.
 * Returned URLs are opaque and may carry scoped credentials; callers must not
 * log or persist them.
 *
 * @param value - Raw `eventStreams` configuration value.
 * @param baseUrl - Base OFREP URL whose origin is trusted.
 * @param options - Parsing options such as additional allowed origins.
 * @returns Deduplicated SSE connection descriptors.
 */
export function parseOfrepEventStreams(
  value: unknown,
  baseUrl?: string,
  options: OfrepEventStreamParseOptions = {}
): OfrepEventStreamConnection[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: OfrepEventStreamConnection[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const entry = candidate as OfrepEventStreamEndpoint;
    if (entry.type !== "sse") continue;
    const url = resolveStreamUrl(entry, baseUrl);
    if (
      !url ||
      seen.has(url) ||
      !isAllowedOfrepEventStreamUrl(url, baseUrl, options.allowedOrigins)
    ) {
      continue;
    }
    seen.add(url);
    result.push({
      type: "sse",
      url,
      inactivityDelaySec:
        normalizeInactivityDelay(entry.inactivityDelaySec) ??
        OFREP_SSE_INACTIVITY_DELAY_SEC,
    });
  }
  return result;
}

/**
 * Incremental SSE frame parser implementing the W3C event-stream format.
 *
 * Multiple `data:` lines are joined with newlines; blank lines dispatch a
 * frame; comment lines are ignored.
 */
export class OfrepSseFrameParser {
  private buffer = "";
  private eventName?: string;
  private dataLines: string[] = [];
  private eventId?: string;
  private retry?: number;

  /**
   * Feeds a chunk into the parser and returns any complete frames.
   *
   * @param chunk - Text chunk received from the stream.
   * @returns Completed SSE frames.
   */
  push(chunk: string): OfrepSseFrame[] {
    const frames: OfrepSseFrame[] = [];
    this.buffer += chunk;
    let newlineIndex = this.buffer.search(/\r\n|\r|\n/);
    while (newlineIndex >= 0) {
      let separatorLength = 1;
      if (
        this.buffer[newlineIndex] === "\r" &&
        this.buffer[newlineIndex + 1] === "\n"
      ) {
        separatorLength = 2;
      }
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + separatorLength);
      const frame = this.consumeLine(line);
      if (frame) frames.push(frame);
      newlineIndex = this.buffer.search(/\r\n|\r|\n/);
    }
    return frames;
  }

  /**
   * Flushes any buffered line at end of stream, returning a final frame when
   * it completes a dispatched event.
   *
   * @returns Any remaining SSE frame.
   */
  flush(): OfrepSseFrame[] {
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      const frame = this.consumeLine(line);
      if (frame) return [frame];
    }
    return [];
  }

  /** Clears the parser buffer and all in-progress frame fields. */
  reset(): void {
    this.buffer = "";
    this.eventName = undefined;
    this.dataLines = [];
    this.eventId = undefined;
    this.retry = undefined;
  }

  private consumeLine(line: string): OfrepSseFrame | undefined {
    if (line.length === 0) return this.dispatch();
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      this.eventName = value;
    } else if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) this.eventId = value;
    } else if (field === "retry") {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        this.retry = Math.floor(parsed);
      }
    }
    return undefined;
  }

  private dispatch(): OfrepSseFrame | undefined {
    const hasData = this.dataLines.length > 0;
    const frame: OfrepSseFrame | undefined = hasData
      ? {
          id: this.eventId,
          event: this.eventName,
          data: this.dataLines.join("\n"),
          retry: this.retry,
        }
      : undefined;
    this.eventName = undefined;
    this.dataLines = [];
    this.eventId = undefined;
    this.retry = undefined;
    return frame;
  }
}

/**
 * Parses an SSE frame's data into an OFREP event payload.
 *
 * Default handling JSON-parses string data; invalid JSON and parser errors
 * yield `undefined`.
 *
 * @param rawData - Raw `data:` payload.
 * @param parser - Optional custom payload parser.
 * @param stream - Stream descriptor passed to a custom parser.
 * @returns The parsed payload, or `undefined` when parsing fails.
 */
export function parseOfrepEventData(
  rawData: string,
  parser?: OfrepSsePayloadParser,
  stream?: OfrepEventStreamConnection
): unknown {
  if (parser) {
    try {
      return parser(rawData, stream as OfrepEventStreamConnection);
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.parse(rawData);
  } catch {
    return undefined;
  }
}

/**
 * Extracts a `refetchEvaluation` OFREP event from a parsed SSE payload.
 *
 * @param payload - Parsed SSE payload.
 * @returns The refetch event, or `undefined` for unknown/malformed payloads.
 */
export function toOfrepRefetchEvent(payload: unknown): OfrepRefetchEvent | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (record.type !== "refetchEvaluation") return undefined;
  const event: OfrepRefetchEvent = { type: "refetchEvaluation" };
  if (typeof record.etag === "string") event.etag = record.etag;
  if (
    typeof record.lastModified === "string" ||
    (typeof record.lastModified === "number" &&
      Number.isFinite(record.lastModified))
  ) {
    event.lastModified = record.lastModified;
  }
  return event;
}

function supportsFetchStreaming(fetchImpl: typeof fetch | undefined): boolean {
  if (typeof fetchImpl !== "function") return false;
  return (
    typeof (globalThis as { ReadableStream?: unknown }).ReadableStream !==
    "undefined"
  );
}

/**
 * Minimal fetch-based SSE client for OFREP event streams.
 *
 * It avoids a hard EventSource dependency so it works in Node runtimes and
 * browsers with fetch streaming, supports Last-Event-ID resume, inactivity
 * close, and exponential reconnection backoff.
 */
export class OfrepEventStreamClient {
  private readonly fetchImpl: typeof fetch;
  private readonly reconnect: boolean;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly connections = new Map<string, StreamConnectionState>();

  /**
   * Creates the stream client.
   *
   * @param options - Fetch, headers, origin policy, callbacks, and reconnect options.
   */
  constructor(private readonly options: OfrepEventStreamClientOptions) {
    this.fetchImpl =
      options.fetchImpl ??
      ((globalThis.fetch as typeof fetch | undefined)
        ? (globalThis.fetch as typeof fetch).bind(globalThis)
        : undefined) as typeof fetch;
    this.reconnect = options.reconnect ?? true;
    this.reconnectDelayMs = Math.max(
      0,
      options.reconnectDelayMs ?? OFREP_SSE_DEFAULT_RECONNECT_DELAY_MS
    );
    this.maxReconnectDelayMs = Math.max(
      this.reconnectDelayMs,
      options.maxReconnectDelayMs ?? OFREP_SSE_MAX_RECONNECT_DELAY_MS
    );
  }

  /**
   * Reports whether the runtime supports fetch streaming.
   *
   * @param fetchImpl - Optional fetch implementation to check.
   * @returns `true` when a fetch function and `ReadableStream` are available.
   */
  static isSupported(fetchImpl?: typeof fetch): boolean {
    return supportsFetchStreaming(
      fetchImpl ??
        ((globalThis.fetch as typeof fetch | undefined)?.bind(
          globalThis
        ) as typeof fetch)
    );
  }

  /** Streams that are currently connected. */
  get active(): OfrepEventStreamConnection[] {
    return [...this.connections.values()]
      .filter((state) => !state.closed && state.controller && !state.controller.signal.aborted)
      .map((state) => state.stream);
  }

  /** Whether at least one stream is connected. */
  get isConnected(): boolean {
    return this.active.length > 0;
  }

  /**
   * Reconciles the active connection set against the supplied streams,
   * enforcing the origin policy and opening newly listed streams. Rejected
   * origins are reported through `onError`.
   *
   * @param streams - Desired stream connections.
   */
  async connect(streams: OfrepEventStreamConnection[]): Promise<void> {
    const allowedStreams: OfrepEventStreamConnection[] = [];
    for (const stream of streams) {
      if (
        isAllowedOfrepEventStreamUrl(
          stream.url,
          this.options.baseUrl,
          this.options.allowedOrigins
        )
      ) {
        allowedStreams.push(stream);
      } else {
        this.options.onError?.(
          new Error("OFREP event stream URL rejected by origin policy")
        );
      }
    }
    const nextUrls = new Set(allowedStreams.map((stream) => stream.url));
    for (const [url, state] of [...this.connections.entries()]) {
      if (!nextUrls.has(url)) this.closeOne(url);
      else
        state.stream =
          allowedStreams.find((entry) => entry.url === url) ?? state.stream;
    }
    const opened: Promise<void>[] = [];
    for (const stream of allowedStreams) {
      const existing = this.connections.get(stream.url);
      if (existing) {
        existing.stream = stream;
        if (
          !existing.closed &&
          !existing.controller &&
          !existing.reconnectTimer
        ) {
          opened.push(this.open(existing));
        }
        continue;
      }
      const state: StreamConnectionState = {
        stream,
        attempt: 0,
        connectedOnce: false,
        closed: false,
      };
      this.connections.set(stream.url, state);
      opened.push(this.open(state));
    }
    await Promise.all(opened);
  }

  /** Aborts and closes every active stream connection. */
  close(): void {
    for (const url of [...this.connections.keys()]) this.closeOne(url);
  }

  private closeOne(url: string): void {
    const state = this.connections.get(url);
    if (!state) return;
    state.closed = true;
    if (state.timer) clearTimeout(state.timer);
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.timer = undefined;
    state.reconnectTimer = undefined;
    try {
      state.controller?.abort();
    } catch {
      // abort is best effort.
    }
    state.controller = undefined;
    this.connections.delete(url);
  }

  private headers(state: StreamConnectionState): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      ...(this.options.headers ?? {}),
    };
    const baseOrigin = originOf(this.options.baseUrl ?? "");
    const streamOrigin = originOf(state.stream.url);
    if (!baseOrigin || !streamOrigin || baseOrigin !== streamOrigin) {
      for (const key of Object.keys(headers)) {
        if (SENSITIVE_HEADER.test(key)) delete headers[key];
      }
    }
    if (state.lastEventId) headers["Last-Event-ID"] = state.lastEventId;
    return headers;
  }

  private resetInactivity(state: StreamConnectionState): void {
    if (state.timer) clearTimeout(state.timer);
    const override = this.options.inactivityDelaySec;
    const seconds =
      typeof override === "number" && Number.isFinite(override) && override >= 1
        ? Math.floor(override)
        : state.stream.inactivityDelaySec;
    const timeoutMs = Math.max(1, seconds) * 1000;
    state.timer = setTimeout(() => {
      if (state.closed) return;
      try {
        state.controller?.abort();
      } catch {
        // abort is best effort.
      }
      state.controller = undefined;
      this.options.onInactivity?.(state.stream);
    }, timeoutMs);
    (state.timer as unknown as { unref?: () => void }).unref?.();
  }

  private scheduleReconnect(state: StreamConnectionState): void {
    if (state.closed || !this.reconnect) return;
    if (this.options.isStreamClosed?.(state.stream)) return;
    if (state.reconnectTimer) return;
    const delay = Math.min(
      this.maxReconnectDelayMs,
      this.reconnectDelayMs * Math.max(1, 2 ** state.attempt)
    );
    state.attempt += 1;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = undefined;
      if (state.closed) return;
      void this.open(state);
    }, delay);
    (state.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private async open(state: StreamConnectionState): Promise<void> {
    if (state.closed) return;
    if (this.options.isStreamClosed?.(state.stream)) {
      this.closeOne(state.stream.url);
      return;
    }
    const controller = new AbortController();
    state.controller = controller;
    let response: Response;
    try {
      response = await this.fetchImpl(state.stream.url, {
        method: "GET",
        headers: this.headers(state),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      state.controller = undefined;
      if (!state.closed) {
        this.options.onError?.(error);
        this.scheduleReconnect(state);
      }
      return;
    }
    if (!response || !response.ok) {
      state.controller = undefined;
      if (!state.closed) {
        this.options.onError?.(
          new Error(
            `OFREP event stream connection failed with HTTP ${
              response?.status ?? "unknown"
            }`
          )
        );
        this.scheduleReconnect(state);
      }
      return;
    }
    const body = response.body as unknown as StreamBodyLike | null;
    if (!body) {
      state.controller = undefined;
      if (!state.closed) {
        this.options.onError?.(
          new Error("OFREP event stream response has no body")
        );
        this.scheduleReconnect(state);
      }
      return;
    }
    state.attempt = 0;
    const wasConnected = state.connectedOnce;
    state.connectedOnce = true;
    this.resetInactivity(state);
    void this.run(state, body, controller, wasConnected);
  }

  private async run(
    state: StreamConnectionState,
    body: StreamBodyLike,
    controller: AbortController,
    wasConnected: boolean
  ): Promise<void> {
    if (wasConnected) {
      try {
        await this.options.onReconnect?.(state.stream);
      } catch (error) {
        this.options.onError?.(error);
      }
    }
    try {
      await this.consume(state, body);
    } catch (error) {
      if (!state.closed && !controller.signal.aborted) {
        this.options.onError?.(error);
      }
    } finally {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
      if (!state.closed && !controller.signal.aborted) {
        state.controller = undefined;
        this.scheduleReconnect(state);
      }
    }
  }

  private async consume(
    state: StreamConnectionState,
    body: StreamBodyLike
  ): Promise<void> {
    const parser = new OfrepSseFrameParser();
    const decoder = new TextDecoder();
    const handleChunk = (chunk: Uint8Array | string): void => {
      const text =
        typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      if (!text) return;
      this.resetInactivity(state);
      for (const frame of parser.push(text)) {
        void this.handleFrame(state, frame);
      }
    };
    if (typeof body.getReader === "function") {
      const reader = body.getReader();
      try {
        for (;;) {
          if (state.closed) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (value) handleChunk(value);
        }
      } finally {
        try {
          reader.releaseLock?.();
        } catch {
          // ignore release errors.
        }
      }
    } else if (typeof body[Symbol.asyncIterator] === "function") {
      const iterator = body[Symbol.asyncIterator]!();
      for (;;) {
        if (state.closed) break;
        const { done, value } = await iterator.next();
        if (done) break;
        if (value) handleChunk(value);
      }
    } else {
      throw new Error("OFREP event stream body is not readable");
    }
    for (const frame of parser.flush()) {
      if (state.closed) break;
      void this.handleFrame(state, frame);
    }
  }

  private async handleFrame(
    state: StreamConnectionState,
    frame: OfrepSseFrame
  ): Promise<void> {
    if (frame.id) state.lastEventId = frame.id;
    const payload = parseOfrepEventData(
      frame.data,
      this.options.parseEventData,
      state.stream
    );
    const event = toOfrepRefetchEvent(payload);
    if (!event) return;
    try {
      await this.options.onRefetch(event, state.stream);
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}
