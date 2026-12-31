import type {
  LoggingConfig,
  LogLevel,
  LogRecord,
} from "@decaf-ts/logging";

/**
 * @description Sentry logger severity names supported by the runtime shim.
 * @summary Union of the method names probed on `runtime.logger` when a decaf
 * record is forwarded as a Sentry log message.
 * @typedef {("trace"|"debug"|"info"|"warn"|"error"|"fatal")} SentryLogSeverity
 */
export type SentryLogSeverity =
  | "trace"
  | "debug"
  | "info"
  | "warn"
  | "error"
  | "fatal";

/**
 * @description Structural subset of the Sentry logger API.
 * @summary Only the severity methods actually used by {@link logSentryMessage}
 * are required; every method is optional so partial mocks work.
 * @interface SentryLoggerLike
 */
export interface SentryLoggerLike {
  /** @description Optional trace-level log method. */
  trace?: (...args: any[]) => void;
  /** @description Optional debug-level log method. */
  debug?: (...args: any[]) => void;
  /** @description Optional info-level log method. */
  info?: (...args: any[]) => void;
  /** @description Optional warn-level log method. */
  warn?: (...args: any[]) => void;
  /** @description Optional error-level log method. */
  error?: (...args: any[]) => void;
  /** @description Optional fatal-level log method. */
  fatal?: (...args: any[]) => void;
  /** @description Optional format helper exposed by Sentry's logger. */
  fmt?: (...args: any[]) => any;
}

/**
 * @description Structural span-status object accepted by Sentry spans.
 * @summary Carries the numeric status code (for example
 * {@link SentrySpanStatusOk} or {@link SentrySpanStatusError}) and an optional
 * human-readable message.
 * @interface SentrySpanStatusLike
 */
export interface SentrySpanStatusLike {
  /** @description Numeric Sentry span status code. */
  code: number;
  /** @description Optional human-readable status message. */
  message?: string;
}

/**
 * @description Minimal structural span contract used by the Sentry shim.
 * @summary Implemented by Sentry spans and test doubles. The shim prefers
 * `setAttributes` over `setAttribute` and always calls `end` when finishing a
 * span.
 * @interface SentrySpanLike
 */
export interface SentrySpanLike {
  /**
   * @description Sets a single span attribute.
   * @param {string} key - Attribute name.
   * @param {unknown} value - Attribute value.
   * @returns {unknown} Implementation-specific result.
   */
  setAttribute?(key: string, value: unknown): unknown;
  /**
   * @description Sets multiple span attributes at once.
   * @param {Record<string, unknown>} attributes - Attribute map.
   * @returns {unknown} Implementation-specific result.
   */
  setAttributes?(attributes: Record<string, unknown>): unknown;
  /**
   * @description Sets the span status.
   * @param {(SentrySpanStatusLike|string)} status - Status object or name.
   * @returns {unknown} Implementation-specific result.
   */
  setStatus?(status: SentrySpanStatusLike | string): unknown;
  /**
   * @description Ends the span.
   * @param {unknown} [timestamp] - Optional end timestamp.
   * @returns {unknown} Implementation-specific result.
   */
  end?(timestamp?: unknown): unknown;
}

/**
 * @description Minimal structural Sentry scope contract.
 * @summary Used as a fallback when the runtime does not expose top-level
 * `setTag`/`setTags`/`setContext`/`addBreadcrumb` helpers.
 * @interface SentryScopeLike
 */
export interface SentryScopeLike {
  /**
   * @description Tags the current scope with one key/value pair.
   * @param {string} key - Tag key.
   * @param {any} value - Tag value.
   * @returns {unknown} Implementation-specific result.
   */
  setTag?(key: string, value: any): unknown;
  /**
   * @description Tags the current scope with multiple key/value pairs.
   * @param {Record<string, any>} tags - Tag map.
   * @returns {unknown} Implementation-specific result.
   */
  setTags?(tags: Record<string, any>): unknown;
  /**
   * @description Sets a named structured context on the scope.
   * @param {string} name - Context name.
   * @param {Record<string, unknown>} context - Context payload.
   * @returns {unknown} Implementation-specific result.
   */
  setContext?(name: string, context: Record<string, unknown>): unknown;
  /**
   * @description Adds a breadcrumb to the scope.
   * @param {SentryBreadcrumb} breadcrumb - Breadcrumb entry.
   * @returns {unknown} Implementation-specific result.
   */
  addBreadcrumb?(breadcrumb: SentryBreadcrumb): unknown;
}

/**
 * @description Breadcrumb payload sent to the Sentry runtime.
 * @summary Carries sanitized decaf attributes in `data`; used for actions,
 * persistence post-write events, request instrumentation, and response finish
 * events. Breadcrumbs never trigger exception capture.
 * @interface SentryBreadcrumb
 */
export interface SentryBreadcrumb {
  /** Human-readable breadcrumb message. */
  message?: string;
  /** Breadcrumb category such as `crud`, `http`, or `decaf.action`. */
  category?: string;
  /** Breadcrumb severity level. */
  level?: SentryLogSeverity | string;
  /** Breadcrumb type such as `http`. */
  type?: string;
  /** Structured breadcrumb payload (sanitized attributes). */
  data?: Record<string, unknown>;
  /** Optional numeric timestamp. */
  timestamp?: number;
}

/**
 * @description Structural Sentry runtime used behind the lazy optional-peer shim.
 * @summary Compatible with the `@sentry/node` namespace/default export and with
 * test doubles injected through {@link setSentryRuntime}. All methods are
 * optional; the shim guards every call and degrades to a no-op when a method is
 * absent or throws. The runtime is resolved lazily and is never loaded by
 * importing this package.
 * @interface SentryRuntimeLike
 */
export interface SentryRuntimeLike {
  /** Captures a live or reconstructed exception. */
  captureException?(exception: unknown, context?: any): unknown;
  /** Captures a plain message event. */
  captureMessage?(message: string, context?: any): unknown;
  /** Adds a breadcrumb to the current scope. */
  addBreadcrumb?(breadcrumb: SentryBreadcrumb): unknown;
  /** Flushes buffered events; receives a timeout in milliseconds. */
  flush?(timeout?: number): unknown;
  /** Optional Sentry structured logger. */
  logger?: SentryLoggerLike;
  /** Sets one global tag. */
  setTag?(key: string, value: any): unknown;
  /** Sets multiple global tags. */
  setTags?(tags: Record<string, any>): unknown;
  /** Sets a named global context. */
  setContext?(name: string, context: Record<string, unknown>): unknown;
  /** Returns the current scope for fallback tag/context/breadcrumb writes. */
  getCurrentScope?(): SentryScopeLike | undefined;
  /** Runs a callback with a cloned scope. */
  withScope?<T>(callback: (scope: SentryScopeLike) => T): T;
  /** Starts an inactive span (used for transactional spans). */
  startInactiveSpan?(options: Record<string, unknown>): SentrySpanLike | undefined;
  /** Starts a span manually with a callback. */
  startSpanManual?(
    options: Record<string, unknown>,
    callback: (span: SentrySpanLike) => unknown
  ): unknown;
  /** Returns the currently active span. */
  getActiveSpan?(): SentrySpanLike | undefined;
}

/**
 * @description Configuration for the last-mile Sentry sanitizer.
 * @summary The sanitizer is defense-in-depth behind logging's own redaction.
 * It never un-redacts values already replaced with a preserved marker,
 * strips reserved envelope keys at the metadata root, and bounds traversal.
 * @interface SentrySanitizerOptions
 */
export interface SentrySanitizerOptions {
  /** Replacement text for redacted keys/patterns (default `"[REDACTED]"`). */
  replacement?: string;
  /** Sensitive key names overriding {@link SentrySensitiveKeys}. */
  keys?: string[];
  /** Regex sources overriding {@link SentrySensitivePatterns}. */
  patterns?: string[];
  /** Maximum traversal depth before emitting `"[MaxDepth]"` (default `12`). */
  maxDepth?: number;
  /** Literal marker values that must pass through unchanged (never un-redacted). */
  preservedRedactions?: string[];
}

/**
 * @description Shared options accepted by every Sentry integration surface.
 * @summary Controls enablement, exception capture, breadcrumb emission, runtime
 * injection, and sanitizer configuration. `enabled` defaults to enabled and is
 * disabled only when explicitly `false`; `captureErrors` and `breadcrumbs`
 * default to enabled and are disabled only when explicitly `false`.
 * `redaction` and `sanitizer` are merged (sanitizer keys win), with the
 * explicit replacement taking precedence over the logging record replacement,
 * which takes precedence over `"[REDACTED]"`.
 * @interface SentryOptions
 */
export interface SentryOptions {
  /** Disables all Sentry emission when set to `false`. */
  enabled?: boolean;
  /** Disables exception capture (logs/breadcrumbs still emitted) when `false`. */
  captureErrors?: boolean;
  /** Disables breadcrumb emission when `false`. */
  breadcrumbs?: boolean;
  /** Explicit runtime (real Sentry namespace or mock) overriding lazy loading. */
  runtime?: SentryRuntimeLike;
  /** Shorthand replacement marker for the sanitizer. */
  replacement?: string;
  /** Sanitizer options configured under the `redaction` alias. */
  redaction?: SentrySanitizerOptions;
  /** Sanitizer options; merged over `redaction` when both are provided. */
  sanitizer?: SentrySanitizerOptions;
}

/**
 * @description Options for the record-aware `SentryTransport`.
 * @summary Extends {@link SentryOptions} with an optional transport `id`
 * (defaults to {@link SentryIntegrationId}).
 * @interface SentryTransportOptions
 * @extends SentryOptions
 */
export interface SentryTransportOptions extends SentryOptions {
  /** Stable transport deduplication id; defaults to `"decaf-sentry"`. */
  id?: string;
}

/**
 * @description Options for the `@transactional` Decoration extension.
 * @summary Extends {@link SentryOptions} with error-capture control for
 * transactional spans. `captureExceptions` defaults to `false`; when `true`,
 * a failing transaction also captures the thrown value as an exception.
 * @interface SentryExtensionOptions
 * @extends SentryOptions
 */
export interface SentryExtensionOptions extends SentryOptions {
  /** Captures thrown/rejected errors as Sentry exceptions when `true`. */
  captureExceptions?: boolean;
}

/**
 * @description Options for the persistence observer.
 * @summary Extends {@link SentryOptions} with the breadcrumb category for
 * post-write events (default `"crud"`).
 * @interface SentryPersistenceObserverOptions
 * @extends SentryOptions
 */
export interface SentryPersistenceObserverOptions extends SentryOptions {
  /** Breadcrumb category applied to observed write events. */
  category?: string;
}

/**
 * @description Options for HTTP/Nest request instrumentation.
 * @summary Controls tag and breadcrumb emission. Request instrumentation never
 * captures exceptions by default; server error capture stays with the
 * application's exception filter/logger.
 * @interface SentryRequestInstrumentationOptions
 * @extends SentryOptions
 */
export interface SentryRequestInstrumentationOptions extends SentryOptions {
  /** Disables `decaf.*` tag updates when `false`. */
  setTags?: boolean;
  /** Disables request/response breadcrumbs when `false`. */
  addBreadcrumb?: boolean;
}

/**
 * @description Options for the optional Express middleware.
 * @summary Adds a hook for resolving the Decaf request context when it is not
 * available on one of the default request properties.
 * @interface SentryHttpMiddlewareOptions
 * @extends SentryRequestInstrumentationOptions
 */
export interface SentryHttpMiddlewareOptions
  extends SentryRequestInstrumentationOptions {
  /**
   * Resolves the Decaf request context for a request/response pair.
   * @param {DecafRequestLike} req - Incoming request-like object.
   * @param {DecafResponseLike} res - Outgoing response-like object.
   * @returns {unknown} Expected to be a context-like object with `get`/`getOrUndefined`.
   */
  getContext?: (
    req: DecafRequestLike,
    res: DecafResponseLike
  ) => unknown;
}

/**
 * @description Installation mode used by {@link installSentry}.
 * @summary `factory` installs {@link SentryFactory} via
 * `Logging.setFactory`; `transport` registers a record-aware
 * {@link SentryTransport} in the logger configuration. Only one mode is
 * installed per process.
 * @typedef {("factory"|"transport")} SentryInstallMode
 */
export type SentryInstallMode = "factory" | "transport";

/**
 * @description Structural record-aware transport accepted by the logging layer.
 * @summary Mirrors the `LogRecordTransport` contract from `@decaf-ts/logging`
 * without importing it as a value: a `log(record)` method receiving the
 * normalized record, optional `id`, `flush`, and `close`.
 * @interface SentryRecordTransportLike
 */
export interface SentryRecordTransportLike {
  /** Optional stable deduplication id. */
  readonly id?: string;
  /**
   * @description Receives the normalized log record.
   * @param {LogRecord} record - Normalized decaf log record.
   * @returns {void}
   */
  log(record: LogRecord): void;
  /** Optional flush hook. */
  flush?(): void | Promise<void>;
  /** Optional close hook. */
  close?(): void | Promise<void>;
}

/**
 * @description Logger-like target accepting logging configuration updates.
 * @summary Used by transport-mode installation to append a Sentry transport to
 * either a specific logger target or the global logging configuration.
 * @interface SentryTransportTarget
 */
export interface SentryTransportTarget {
  /**
   * @description Applies a partial logging configuration.
   * @param {Partial<LoggingConfig>} config - Configuration patch.
   * @returns {unknown} Implementation-specific result.
   */
  setConfig(config: Partial<LoggingConfig>): unknown;
}

/**
 * @description Options for {@link installSentry} and its convenience wrappers.
 * @summary Adds single-mode installation controls on top of
 * {@link SentryOptions}. If `mode` is omitted, a supplied `transport` selects
 * `transport` mode; otherwise `factory` mode is used.
 * @interface InstallSentryOptions
 * @extends SentryOptions
 */
export interface InstallSentryOptions extends SentryOptions {
  /** Explicit installation mode; never installs both modes automatically. */
  mode?: SentryInstallMode;
  /** Custom record-aware transport used in `transport` mode. */
  transport?: SentryRecordTransportLike;
  /** Transport id override used when the installer creates its own transport. */
  transportId?: string;
  /** Specific logger target to configure instead of the global logging config. */
  logger?: SentryTransportTarget;
  /** Existing transport list used when installing onto a specific logger. */
  transports?: object[];
}

/**
 * @description Result returned by {@link installSentry}.
 * @summary Reports the active mode, whether a previous installation already
 * existed (idempotent repeat call), and the transport when in transport mode.
 * @interface SentryInstallation
 */
export interface SentryInstallation {
  /** Active installation mode. */
  mode: SentryInstallMode;
  /** `true` when the call returned an existing installation unchanged. */
  alreadyInstalled: boolean;
  /** Installed transport in `transport` mode. */
  transport?: SentryRecordTransportLike;
}

/**
 * @description Mapping from a decaf level to a Sentry logger level and capture flag.
 * @summary See {@link SentryLevelMap} for the A5.4 table.
 * @interface SentryLevelMapping
 */
export interface SentryLevelMapping {
  /** Sentry logger method used for the message. */
  logger: SentryLogSeverity;
  /** Whether an attached `Error` should be captured as an exception. */
  capture: boolean;
}

/**
 * @description Decaf log level or custom level string accepted by the mapper.
 * @summary Unknown values fall back to Sentry `info` without capture.
 * @typedef {(LogLevel|string)} SentryDecafLevel
 */
export type SentryDecafLevel = LogLevel | string;

/**
 * @description Structural Decaf context used for named-value extraction.
 * @summary Used by transaction spans and request instrumentation to read only
 * explicitly named keys through `getOrUndefined`/`get`. The context is never
 * serialized wholesale.
 * @interface SentryContextLike
 */
export interface SentryContextLike {
  /** Reads a context value (may throw when missing). */
  get?(key: any): any;
  /** Reads a context value, returning `undefined` when missing. */
  getOrUndefined?(key: any): any;
  /** Accumulates values into the context. */
  accumulate?(value: any): unknown;
  /** Overrides context configuration. */
  override?(conf: any): unknown;
  /** Returns context overrides for propagation. */
  toOverrides?(): Record<string, unknown>;
  /** Context cache accumulator when present. */
  cache?: unknown;
}

/**
 * @description Structural request context accepted by request instrumentation.
 * @summary Only the named auth/context keys plus `uuid` are read; raw headers,
 * tokens, and JWTs are never forwarded to Sentry.
 * @interface DecafRequestContextLike
 */
export interface DecafRequestContextLike {
  /** Request context uuid, forwarded as `decaf.request.uuid`. */
  uuid?: string;
  /** Reads a named context value returning `undefined` when missing. */
  getOrUndefined?(key: any): any;
  /** Reads a named context value. */
  get?(key: any): any;
  /** Optional headers map (never copied into Sentry attributes). */
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * @description Minimal Express-style request shape used by request instrumentation.
 * @summary Only method/path/id/header-free metadata is inspected.
 * @interface DecafRequestLike
 */
export interface DecafRequestLike {
  /** HTTP method. */
  method?: string;
  /** Full request URL. */
  url?: string;
  /** Original request URL. */
  originalUrl?: string;
  /** Request path. */
  path?: string;
  /** Client IP (not forwarded by default). */
  ip?: string;
  /** Request headers (never copied into Sentry attributes). */
  headers?: Record<string, string | string[] | undefined>;
  /** Additional framework-specific request properties. */
  [key: string]: unknown;
}

/**
 * @description Minimal Express-style response shape used by the HTTP middleware.
 * @summary The middleware listens for `finish` once per response object and
 * reads `statusCode`; it never captures exceptions.
 * @interface DecafResponseLike
 */
export interface DecafResponseLike {
  /** Final HTTP status code. */
  statusCode?: number;
  /** Registers an event listener. */
  on?(event: string, listener: (...args: any[]) => void): unknown;
  /** Registers a one-shot event listener. */
  once?(event: string, listener: (...args: any[]) => void): unknown;
  /** Removes an event listener. */
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  /** Additional framework-specific response properties. */
  [key: string]: unknown;
}
