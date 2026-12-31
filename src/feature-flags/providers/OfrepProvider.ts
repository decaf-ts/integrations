/**
 * @module integrations/feature-flags/providers/OfrepProvider
 * @summary OpenFeature provider implementing OFREP 0.4 over HTTP with optional SSE invalidation.
 */
import type {
  ErrorCode,
  EvaluationContext,
  EvaluationReason,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
  SnapshotCapableProvider,
} from "../openfeature/types";
import {
  OfrepEventStreamClient,
  parseOfrepEventStreams,
  type OfrepEventStreamConnection,
  type OfrepRefetchEvent,
  type OfrepSsePayloadParser,
} from "../OfrepEventStreams";
import type { FeatureFlagInvalidationAdapter } from "../invalidation/types";
import { sanitizeFeatureFlagError } from "../utils";

/** Change-detection transport used by the OFREP provider. */
export type OfrepChangeDetection = "polling" | "sse" | "none";

/** Invalidation event emitted after an SSE-triggered re-fetch. */
export interface OfrepInvalidationEvent {
  /** Event discriminator. */
  readonly type: "invalidation";
  /** Event source identifier. */
  readonly source: "ofrep-sse";
  /** Reason for the invalidation. */
  readonly reason: "invalidation";
  /** Epoch timestamp (ms) of the invalidation. */
  readonly at: number;
  /** SSE-provided entity tag used for the conditional re-fetch. */
  readonly etag?: string;
  /** SSE-provided last-modified marker used for the re-fetch. */
  readonly lastModified?: string | number;
}

/** Listener invoked for OFREP SSE invalidation events. */
export type OfrepInvalidationListener = (
  event: OfrepInvalidationEvent
) => void;

/** Options for a bulk OFREP snapshot re-fetch. */
export interface OfrepSnapshotOptions {
  /**
   * Performs a full unconditional re-fetch (no If-None-Match and no
   * SSE-triggered query metadata).
   */
  unconditional?: boolean;
  /** SSE-provided etag sent as `flagConfigEtag` on the re-fetch. */
  flagConfigEtag?: string;
  /** SSE-provided timestamp sent as `flagConfigLastModified`. */
  flagConfigLastModified?: string | number;
}

/** Options for {@link OfrepProvider}. */
export interface OfrepProviderOptions {
  /** Base URL of the OFREP-compatible service. */
  baseUrl: string;
  /** Additional HTTP headers sent with evaluation requests. */
  headers?: Record<string, string>;
  /** Fetch implementation; defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Number of retries after a failed request. */
  retries?: number;
  /** Delay between retries in milliseconds. */
  retryDelayMs?: number;
  /**
   * Change-detection transport. `"polling"` (default) parses and exposes
   * `eventStreams` from evaluation responses while refresh is driven by the
   * runtime/scheduler poll. `"sse"` additionally connects to advertised SSE
   * streams when the runtime fetch transport supports streaming and re-fetches
   * on `refetchEvaluation`. `"none"` ignores event streams.
   */
  changeDetection?: OfrepChangeDetection;
  /** Fetch implementation used for SSE streams; defaults to `fetchImpl`. */
  eventStreamFetchImpl?: typeof fetch;
  /** Headers used for SSE streams; defaults to `headers`. */
  eventStreamHeaders?: Record<string, string>;
  /**
   * Explicit operator allowlist of event-stream origins. Same-origin streams
   * (matching `baseUrl`) are allowed by default; cross-origin streams are
   * rejected unless their origin is listed here. Sensitive provider headers
   * are never forwarded to cross-origin streams.
   */
  eventStreamAllowedOrigins?: string[];
  /** Whether to reconnect dropped SSE streams. */
  eventStreamReconnect?: boolean;
  /** Base reconnect delay for SSE streams in milliseconds. */
  eventStreamReconnectDelayMs?: number;
  /** Client-side override for the advertised inactivity delay (seconds). */
  inactivityDelaySec?: number;
  /** Custom parser converting raw SSE data into an OFREP payload. */
  parseEventData?: OfrepSsePayloadParser;
  /** Callback invoked on HTTP, parsing, or SSE errors. */
  onError?: (error: unknown) => void;
  /** Listener invoked when an SSE refetch invalidates the snapshot. */
  onInvalidation?: OfrepInvalidationListener;
}

interface OfrepFlag {
  key: string;
  value?: unknown;
  reason?: string;
  variant?: string;
  metadata?: Record<string, string | number | boolean>;
  errorCode?: string;
  errorDetails?: string;
  eventStreams?: unknown;
}

interface OfrepBulkResponse {
  flags?: OfrepFlag[];
  eventStreams?: unknown[];
  metadata?: unknown;
}

type OfrepResult =
  | ResolutionDetails<unknown>
  | { errorCode?: string; errorDetails?: string; value?: undefined };

function mapErrorCode(code?: string): ErrorCode {
  switch (code) {
    case "PROVIDER_NOT_READY":
    case "PROVIDER_FATAL":
    case "FLAG_NOT_FOUND":
    case "PARSE_ERROR":
    case "TYPE_MISMATCH":
    case "TARGETING_KEY_MISSING":
    case "INVALID_CONTEXT":
    case "GENERAL":
      return code;
    default:
      return "GENERAL";
  }
}

function isCodeDefaultFlag(flag: OfrepFlag): boolean {
  return (
    !flag.errorCode && !Object.prototype.hasOwnProperty.call(flag, "value")
  );
}

function toResolution(flag: OfrepFlag): ResolutionDetails<unknown> {
  if (flag.errorCode) {
    return {
      value: undefined,
      reason: "ERROR",
      errorCode: mapErrorCode(flag.errorCode),
      errorMessage:
        flag.errorDetails === undefined
          ? undefined
          : sanitizeFeatureFlagError(flag.errorDetails),
      flagMetadata: flag.metadata,
    };
  }
  if (isCodeDefaultFlag(flag)) {
    return {
      value: undefined,
      variant: flag.variant,
      reason: "DEFAULT",
      flagMetadata: flag.metadata,
    };
  }
  return {
    value: flag.value,
    variant: flag.variant,
    reason: (flag.reason as EvaluationReason | undefined) ?? "STATIC",
    flagMetadata: flag.metadata,
  };
}

async function readErrorPayload(
  response: Response
): Promise<Record<string, unknown> | undefined> {
  try {
    const text =
      typeof response.text === "function"
        ? await response.text()
        : JSON.stringify(await response.json());
    if (!text) return undefined;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function withErrorPayload<T extends ResolutionDetails<unknown>>(
  details: T,
  payload?: Record<string, unknown>
): T {
  if (!payload) return details;
  const next: ResolutionDetails<unknown> = { ...details };
  if (typeof payload.errorDetails === "string") {
    next.errorMessage = sanitizeFeatureFlagError(payload.errorDetails);
  }
  if (
    payload.metadata &&
    typeof payload.metadata === "object" &&
    !Array.isArray(payload.metadata)
  ) {
    next.flagMetadata = payload.metadata as Record<
      string,
      string | number | boolean
    >;
  }
  return next as T;
}

function cloneDetails(
  details: ResolutionDetails<unknown>
): ResolutionDetails<unknown> {
  return { ...details, flagMetadata: details.flagMetadata };
}

/**
 * @summary OFREP 0.4 client provider.
 * @description Single and bulk evaluation over plain HTTP with ETag/304 reuse,
 * timeout/retry, and standard error mapping. No vendor client is used.
 */
export class OfrepProvider
  implements
    FeatureFlagProvider,
    SnapshotCapableProvider,
    FeatureFlagInvalidationAdapter
{
  /** Provider metadata identifying this as the OFREP provider. */
  readonly metadata = { name: "ofrep" };
  private etag?: string;
  private cached: Record<string, ResolutionDetails<unknown>> = {};
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly changeDetection: OfrepChangeDetection;
  private eventStreamsValue: OfrepEventStreamConnection[] = [];
  private streamClient?: OfrepEventStreamClient;
  private streamKey?: string;
  private invalidationListeners = new Set<OfrepInvalidationListener>();
  private refetchInFlight?: Promise<void>;
  private activeContext: EvaluationContext = {};
  private closed = false;
  private lastInvalidatedAt?: number;

  /**
   * Creates the OFREP provider.
   *
   * @param options - Base URL, transport, retry, and SSE options.
   */
  constructor(private readonly options: OfrepProviderOptions) {
    this.fetchImpl =
      options.fetchImpl ?? (globalThis.fetch as typeof fetch).bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.retries = options.retries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 100;
    this.changeDetection = options.changeDetection ?? "polling";
  }

  /** Provider name (`"ofrep"`). */
  get name(): string {
    return this.metadata.name;
  }

  /** Whether the SSE change-detection transport is connected. */
  get running(): boolean {
    return this.sseConnected;
  }

  /** Epoch timestamp (ms) of the last SSE-driven invalidation. */
  get lastInvalidationAt(): number | undefined {
    return this.lastInvalidatedAt;
  }

  /**
   * Parsed OFREP `eventStreams` from the most recent evaluation response.
   * URLs are opaque and may contain credentials; do not log them.
   */
  get eventStreams(): readonly OfrepEventStreamConnection[] {
    return [...this.eventStreamsValue];
  }

  /** Whether an SSE stream client is currently connected. */
  get sseConnected(): boolean {
    return !!this.streamClient?.isConnected;
  }

  /**
   * Subscribes to SSE-driven invalidation events.
   *
   * @param listener - Invalidation listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: OfrepInvalidationListener): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  private emitInvalidation(event: OfrepInvalidationEvent): void {
    this.lastInvalidatedAt = event.at;
    try {
      this.options.onInvalidation?.(event);
    } catch {
      // Observability handlers must never break refresh handling.
    }
    for (const listener of this.invalidationListeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break refresh handling.
      }
    }
  }

  private stopEventStreams(): void {
    this.streamClient?.close();
    this.streamClient = undefined;
    this.streamKey = undefined;
  }

  private applyEventStreams(raw: unknown): void {
    const parsed = parseOfrepEventStreams(raw, this.options.baseUrl, {
      allowedOrigins: this.options.eventStreamAllowedOrigins,
    });
    this.eventStreamsValue = parsed;
    if (this.changeDetection === "none") {
      this.stopEventStreams();
      return;
    }
    if (this.changeDetection !== "sse" || parsed.length === 0) {
      this.stopEventStreams();
      return;
    }
    const fetchImpl =
      this.options.eventStreamFetchImpl ?? this.options.fetchImpl;
    if (!OfrepEventStreamClient.isSupported(fetchImpl)) {
      this.stopEventStreams();
      return;
    }
    const key = parsed
      .map(
        (stream) =>
          `${stream.type}:${stream.url}:${stream.inactivityDelaySec}`
      )
      .join("|");
    if (key === this.streamKey && this.streamClient?.isConnected) return;
    if (!this.streamClient) {
      this.streamClient = new OfrepEventStreamClient({
        fetchImpl,
        headers:
          this.options.eventStreamHeaders ?? this.options.headers,
        baseUrl: this.options.baseUrl,
        allowedOrigins: this.options.eventStreamAllowedOrigins,
        parseEventData: this.options.parseEventData,
        inactivityDelaySec: this.options.inactivityDelaySec,
        reconnect: this.options.eventStreamReconnect,
        reconnectDelayMs: this.options.eventStreamReconnectDelayMs,
        isStreamClosed: () => this.closed,
        onError: (error) => this.options.onError?.(error),
        onRefetch: (event) => this.runRefetch(event),
        onReconnect: () => this.runRefetch({ reconnect: true }),
      });
    }
    this.streamKey = key;
    void this.streamClient.connect(parsed).catch((error) => {
      this.options.onError?.(error);
    });
  }

  private runRefetch(
    info: OfrepRefetchEvent | { reconnect: true }
  ): Promise<void> {
    if (this.refetchInFlight) return this.refetchInFlight;
    const reconnect = "reconnect" in info;
    const snapshotOptions: OfrepSnapshotOptions = reconnect
      ? { unconditional: true }
      : {
          flagConfigEtag: (info as OfrepRefetchEvent).etag,
          flagConfigLastModified: (info as OfrepRefetchEvent).lastModified,
        };
    const run: Promise<void> = (async () => {
      try {
        await this.snapshot(this.activeContext, snapshotOptions);
        this.emitInvalidation({
          type: "invalidation",
          source: "ofrep-sse",
          reason: "invalidation",
          at: Date.now(),
          etag: reconnect
            ? undefined
            : (info as OfrepRefetchEvent).etag,
          lastModified: reconnect
            ? undefined
            : (info as OfrepRefetchEvent).lastModified,
        });
      } catch (error) {
        this.options.onError?.(error);
      }
    })().finally(() => {
      if (this.refetchInFlight === run) this.refetchInFlight = undefined;
    });
    this.refetchInFlight = run;
    return run;
  }

  private refetchQuery(
    options: OfrepSnapshotOptions
  ): Record<string, string | number> | undefined {
    if (options.unconditional) return undefined;
    const query: Record<string, string | number> = {};
    if (typeof options.flagConfigEtag === "string") {
      query.flagConfigEtag = options.flagConfigEtag;
    }
    if (
      typeof options.flagConfigLastModified === "string" ||
      (typeof options.flagConfigLastModified === "number" &&
        Number.isFinite(options.flagConfigLastModified))
    ) {
      query.flagConfigLastModified = options.flagConfigLastModified;
    }
    return Object.keys(query).length > 0 ? query : undefined;
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async request(
    path: string,
    context: EvaluationContext,
    options: {
      bulk?: boolean;
      unconditional?: boolean;
      query?: Record<string, string | number>;
    } = {}
  ): Promise<Response> {
    let url = `${this.options.baseUrl.replace(/\/$/, "")}${path}`;
    if (options.query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(options.query)) {
        params.append(key, String(value));
      }
      const queryString = params.toString();
      if (queryString) {
        url += `${path.includes("?") ? "&" : "?"}${queryString}`;
      }
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(this.options.headers ?? {}),
    };
    if (options.bulk && this.etag && !options.unconditional) {
      headers["If-None-Match"] = this.etag;
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ context }),
          redirect: "error",
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (
          (response.status === 429 || response.status >= 500) &&
          attempt < this.retries
        ) {
          await this.delay(this.retryDelayMs * (attempt + 1));
          continue;
        }
        return response;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (attempt < this.retries) {
          await this.delay(this.retryDelayMs * (attempt + 1));
          continue;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("OFREP request failed");
  }

  private async body(flag: OfrepFlag): Promise<ResolutionDetails<unknown>> {
    return toResolution(flag);
  }

  private async single(
    key: string,
    context: EvaluationContext,
    type: "boolean" | "string" | "number" | "object" | "raw",
    defaultValue: unknown
  ): Promise<ResolutionDetails<unknown>> {
    this.activeContext = context;
    let response: Response;
    try {
      response = await this.request(
        `/ofrep/v1/evaluate/flags/${encodeURIComponent(key)}`,
        context
      );
    } catch (error) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "GENERAL",
        errorMessage: sanitizeFeatureFlagError(error),
      };
    }
    if (response.status === 404) {
      const payload = await readErrorPayload(response);
      return withErrorPayload(
        {
          value: defaultValue,
          reason: "ERROR" as const,
          errorCode: "FLAG_NOT_FOUND" as const,
        },
        payload
      );
    }
    if (response.status === 400) {
      const payload = await readErrorPayload(response);
      const errorCode =
        typeof payload?.errorCode === "string"
          ? mapErrorCode(payload.errorCode)
          : "INVALID_CONTEXT";
      return withErrorPayload(
        {
          value: defaultValue,
          reason: "ERROR" as const,
          errorCode,
        },
        payload
      );
    }
    if (!response.ok) {
      const payload = await readErrorPayload(response);
      return withErrorPayload(
        {
          value: defaultValue,
          reason: "ERROR" as const,
          errorCode: "GENERAL" as const,
          errorMessage: `OFREP HTTP ${response.status}`,
        },
        payload
      );
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "PARSE_ERROR",
        errorMessage: sanitizeFeatureFlagError(error),
      };
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      typeof (raw as OfrepFlag).key !== "string"
    ) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "PARSE_ERROR",
        errorMessage: "OFREP single response was not a valid flag object",
      };
    }
    const flag = raw as OfrepFlag;
    if ("eventStreams" in flag) {
      this.applyEventStreams(flag.eventStreams);
    }
    const details = await this.body(flag);
    if (details.errorCode) return { ...details, value: defaultValue };
    if (isCodeDefaultFlag(flag)) {
      return { ...details, value: defaultValue, reason: "DEFAULT" };
    }
    if (type === "boolean") {
      if (typeof details.value !== "boolean") {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (type === "string") {
      if (typeof details.value !== "string") {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (type === "number") {
      if (
        typeof details.value !== "number" ||
        !Number.isFinite(details.value)
      ) {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (
      type === "object" &&
      (!details.value ||
        typeof details.value !== "object" ||
        Array.isArray(details.value))
    ) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
      };
    }
    return details;
  }

  /**
   * Resolves a boolean flag by evaluating the single-flag OFREP endpoint.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or mismatched.
   * @param context - Evaluation context.
   * @returns Boolean resolution details.
   */
  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    return this.single(key, context, "boolean", defaultValue) as Promise<
      ResolutionDetails<boolean>
    >;
  }

  /**
   * Resolves a string flag by evaluating the single-flag OFREP endpoint.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or mismatched.
   * @param context - Evaluation context.
   * @returns String resolution details.
   */
  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    return this.single(key, context, "string", defaultValue) as Promise<
      ResolutionDetails<string>
    >;
  }

  /**
   * Resolves a numeric flag by evaluating the single-flag OFREP endpoint.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or mismatched.
   * @param context - Evaluation context.
   * @returns Number resolution details.
   */
  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    return this.single(key, context, "number", defaultValue) as Promise<
      ResolutionDetails<number>
    >;
  }

  /**
   * Resolves an object-valued flag by evaluating the single-flag OFREP endpoint.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or mismatched.
   * @param context - Evaluation context.
   * @returns Object resolution details.
   */
  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    return this.single(key, context, "object", defaultValue) as Promise<
      ResolutionDetails<T>
    >;
  }

  /**
   * Resolves a flag without type coercion, preserving the provider's raw value.
   *
   * @param key - Feature flag key.
   * @param context - Evaluation context.
   * @returns Raw resolution details.
   */
  async resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    return this.single(key, context, "raw", undefined);
  }

  /**
   * Performs a bulk OFREP evaluation, reusing the cached snapshot on HTTP 304
   * and applying advertised event streams. Throws on malformed or failed
   * responses.
   *
   * @param context - Evaluation context.
   * @param options - Conditional or unconditional refetch options.
   * @returns Flag resolution details keyed by flag key.
   */
  async snapshot(
    context: EvaluationContext = {},
    options: OfrepSnapshotOptions = {}
  ): Promise<Record<string, ResolutionDetails<unknown>>> {
    this.activeContext = context;
    let response: Response;
    try {
      response = await this.request("/ofrep/v1/evaluate/flags", context, {
        bulk: true,
        unconditional: options.unconditional,
        query: this.refetchQuery(options),
      });
    } catch (error) {
      throw error instanceof Error
        ? error
        : new Error("OFREP bulk request failed");
    }
    if (response.status === 304) {
      return Object.fromEntries(
        Object.entries(this.cached).map(([key, details]) => [
          key,
          { ...cloneDetails(details), reason: "CACHED" },
        ])
      );
    }
    if (response.status === 400) {
      const payload = await readErrorPayload(response);
      const parts = [
        typeof payload?.errorCode === "string" ? payload.errorCode : undefined,
        typeof payload?.errorDetails === "string"
          ? sanitizeFeatureFlagError(payload.errorDetails)
          : undefined,
      ].filter((part): part is string => typeof part === "string");
      throw new Error(
        `OFREP bulk request rejected the evaluation context${
          parts.length > 0 ? `: ${parts.join(": ")}` : ""
        }`
      );
    }
    if (!response.ok) {
      const payload = await readErrorPayload(response);
      const detail =
        typeof payload?.errorDetails === "string"
          ? `: ${sanitizeFeatureFlagError(payload.errorDetails)}`
          : "";
      throw new Error(
        `OFREP bulk request failed with HTTP ${response.status}${detail}`
      );
    }
    const etag = response.headers.get("ETag") ?? undefined;
    let body: OfrepBulkResponse;
    try {
      body = (await response.json()) as OfrepBulkResponse;
    } catch (error) {
      throw new Error(
        `OFREP bulk response was not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("OFREP bulk response was not a valid JSON object");
    }
    if (!Array.isArray(body.flags)) {
      throw new Error("OFREP bulk response is missing a flags array");
    }
    this.etag = etag;
    this.applyEventStreams(body.eventStreams ?? []);
    const next: Record<string, ResolutionDetails<unknown>> = {};
    for (const flag of body.flags) {
      if (
        !flag ||
        typeof flag !== "object" ||
        Array.isArray(flag) ||
        typeof flag.key !== "string"
      ) {
        throw new Error(
          "OFREP bulk response contained an invalid flag evaluation"
        );
      }
      next[flag.key] = toResolution(flag);
    }
    this.cached = next;
    return Object.fromEntries(
      Object.entries(next).map(([key, details]) => [key, cloneDetails(details)])
    );
  }

  /**
   * Primes the provider. In SSE mode this performs an initial bulk evaluation
   * to discover advertised event streams; failures are reported via `onError`
   * so polling and explicit refresh remain available as fallbacks.
   *
   * @param context - Initial evaluation context.
   */
  async initialize(context: EvaluationContext = {}): Promise<void> {
    this.activeContext = context;
    if (this.changeDetection !== "sse") return;
    try {
      await this.snapshot(context);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * Updates the active context and re-primes SSE streams in SSE mode.
   *
   * @param _oldContext - Previous evaluation context.
   * @param newContext - New evaluation context.
   */
  async onContextChanged(
    _oldContext: EvaluationContext,
    newContext: EvaluationContext
  ): Promise<void> {
    this.activeContext = newContext;
    if (this.changeDetection !== "sse") return;
    try {
      await this.snapshot(newContext);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * Performs a full unconditional bulk re-fetch, bypassing conditional reuse.
   *
   * @param context - Evaluation context; defaults to the active context.
   * @returns The refreshed snapshot.
   */
  async refresh(
    context: EvaluationContext = this.activeContext
  ): Promise<Record<string, ResolutionDetails<unknown>>> {
    return this.snapshot(context, { unconditional: true });
  }

  /** Closes active SSE connections without disabling the provider. */
  stop(): void {
    this.stopEventStreams();
  }

  /** Permanently shuts down the provider, closing streams and clearing listeners. */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.stopEventStreams();
    this.invalidationListeners.clear();
  }
}

export type { OfrepResult };
