import { sanitizeSentryException } from "./sanitizer";
import type {
  SentryBreadcrumb,
  SentryLogSeverity,
  SentryRuntimeLike,
  SentrySanitizerOptions,
  SentryScopeLike,
  SentrySpanLike,
  SentrySpanStatusLike,
} from "./types";

/** Optional peer module specifier loaded lazily on first use. */
const SENTRY_NODE_SPECIFIER: string = "@sentry/node";
/** Upper bound for operations buffered while the Sentry runtime is unavailable. */
const MAX_PENDING_OPERATIONS = 500;

/**
 * @description Callback executed with a resolved Sentry runtime.
 * @summary Queued by {@link runWithSentryRuntime} until a runtime is injected
 * or loaded.
 * @typedef {function(SentryRuntimeLike): void} RuntimeHandler
 */
type RuntimeHandler = (runtime: SentryRuntimeLike) => void;

let injectedRuntime: SentryRuntimeLike | undefined;
let loadedRuntime: SentryRuntimeLike | undefined;
let loadPromise: Promise<SentryRuntimeLike | undefined> | undefined;
let loadFailureAt: number | undefined;
let pendingOperations: RuntimeHandler[] = [];
const LOAD_RETRY_INTERVAL_MS = 30_000;

/**
 * @description Checks whether a value structurally resembles a Sentry runtime.
 * @summary Accepts objects exposing at least one of `captureException`,
 * `captureMessage`, `addBreadcrumb`, `flush`, `startInactiveSpan`,
 * `startSpanManual`, or a non-null `logger` object.
 * @param {unknown} value - Candidate runtime export.
 * @returns {boolean} `true` when the value can be used as a runtime.
 */
function looksLikeRuntime(value: unknown): value is SentryRuntimeLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.captureException === "function" ||
    typeof candidate.captureMessage === "function" ||
    typeof candidate.addBreadcrumb === "function" ||
    typeof candidate.flush === "function" ||
    typeof candidate.startInactiveSpan === "function" ||
    typeof candidate.startSpanManual === "function" ||
    (candidate.logger !== null &&
      typeof candidate.logger === "object" &&
      candidate.logger !== undefined)
  );
}

/**
 * @description Normalizes an imported `@sentry/node` module namespace.
 * @summary Prefers a runtime-shaped `default` export, then the namespace
 * itself; returns `undefined` for interop shapes that expose neither.
 * @param {unknown} module - Dynamically imported module namespace.
 * @returns {SentryRuntimeLike | undefined} The usable runtime or `undefined`.
 */
function normalizeSentryModule(module: unknown): SentryRuntimeLike | undefined {
  if (!module || typeof module !== "object") return undefined;
  const namespace = module as Record<string, unknown>;
  const candidateDefault = namespace.default;
  if (looksLikeRuntime(candidateDefault)) return candidateDefault;
  if (looksLikeRuntime(namespace)) return namespace;
  return undefined;
}

/**
 * @description Replays buffered operations against a resolved runtime.
 * @summary Drains the pending queue and invokes each handler in order,
 * isolating handler failures so one throw does not abort the rest.
 * @param {SentryRuntimeLike} runtime - Runtime to replay against.
 * @returns {void}
 */
function flushPending(runtime: SentryRuntimeLike): void {
  const operations = pendingOperations;
  pendingOperations = [];
  operations.forEach((operation) => {
    try {
      operation(runtime);
    } catch {
      return;
    }
  });
}

/**
 * @description Drops all queued operations without replaying them.
 * @returns {void}
 */
function clearPending(): void {
  pendingOperations = [];
}

/**
 * @description Returns the active Sentry runtime.
 * @summary Prefers the explicitly injected runtime over the lazily loaded
 * `@sentry/node` runtime; returns `undefined` when neither exists.
 * @returns {SentryRuntimeLike | undefined} The active runtime, if any.
 * @function getSentryRuntime
 */
export function getSentryRuntime(): SentryRuntimeLike | undefined {
  return injectedRuntime ?? loadedRuntime;
}

/**
 * @description Injects a runtime for all Sentry surfaces.
 * @summary Primarily used by tests to pass a mock runtime without installing
 * `@sentry/node`. Setting a runtime immediately replays operations buffered
 * while no runtime was available; passing `null` or `undefined` clears the
 * injection so lazy loading applies again.
 * @param {SentryRuntimeLike | null} [runtime] - Runtime to inject or `null` to clear.
 * @returns {void}
 * @function setSentryRuntime
 */
export function setSentryRuntime(
  runtime?: SentryRuntimeLike | null
): void {
  injectedRuntime = runtime ?? undefined;
  if (injectedRuntime) flushPending(injectedRuntime);
}

/**
 * @description Clears injected and loaded runtimes plus the pending queue.
 * @summary Allows a later load/injection to start from a clean state. Does not
 * unload the `@sentry/node` module from the process module cache.
 * @returns {void}
 * @function resetSentryRuntime
 */
export function resetSentryRuntime(): void {
  injectedRuntime = undefined;
  loadedRuntime = undefined;
  loadPromise = undefined;
  loadFailureAt = undefined;
  pendingOperations = [];
}

/**
 * @description Lazily loads the optional `@sentry/node` peer.
 * @summary Returns an already injected/loaded runtime immediately. Otherwise
 * performs a guarded dynamic import (ignored by bundlers) of `@sentry/node`,
 * normalizes the module, caches the result, and replays pending operations. A
 * missing peer, interop mismatch, or import failure resolves to `undefined`
 * instead of throwing, and clears the pending queue.
 * @returns {Promise<SentryRuntimeLike | undefined>} The loaded runtime or
 * `undefined` when unavailable.
 * @function loadSentryRuntime
 */
export function loadSentryRuntime(): Promise<SentryRuntimeLike | undefined> {
  if (injectedRuntime) return Promise.resolve(injectedRuntime);
  if (loadedRuntime) return Promise.resolve(loadedRuntime);
  if (loadPromise) return loadPromise;
  if (
    loadFailureAt !== undefined &&
    Date.now() - loadFailureAt < LOAD_RETRY_INTERVAL_MS
  ) {
    return Promise.resolve(undefined);
  }
  const specifier = SENTRY_NODE_SPECIFIER;
  loadPromise = import(/* webpackIgnore: true */ specifier)
    .then((module) => {
      const runtime = normalizeSentryModule(module);
      if (runtime) {
        loadedRuntime = runtime;
        loadFailureAt = undefined;
        flushPending(runtime);
      } else {
        loadFailureAt = Date.now();
        loadPromise = undefined;
        clearPending();
      }
      return runtime;
    })
    .catch(() => {
      loadFailureAt = Date.now();
      loadPromise = undefined;
      clearPending();
      return undefined;
    });
  return loadPromise;
}

/**
 * @description Runs a handler with the resolved Sentry runtime or queues it.
 * @summary Uses the active runtime (`getSentryRuntime`) or an explicit runtime.
 * When one is available, runs the handler and swallows handler errors. When
 * none is available, queues the handler (dropping the oldest entry past
 * {@link MAX_PENDING_OPERATIONS}) and kicks off lazy loading; the handler is
 * replayed once a runtime is injected or loaded.
 * @param {RuntimeHandler} handler - Operation receiving the runtime.
 * @param {SentryRuntimeLike} [explicitRuntime] - Fallback runtime to use.
 * @returns {void}
 * @function runWithSentryRuntime
 */
export function runWithSentryRuntime(
  handler: RuntimeHandler,
  explicitRuntime?: SentryRuntimeLike
): void {
  const runtime = getSentryRuntime() ?? explicitRuntime;
  if (runtime) {
    try {
      handler(runtime);
    } catch {
      return;
    }
    return;
  }
  if (pendingOperations.length >= MAX_PENDING_OPERATIONS) {
    pendingOperations.shift();
  }
  pendingOperations.push(handler);
  void loadSentryRuntime();
}

/**
 * @description Checks whether a tag value is a string, number, or boolean.
 * @param {unknown} value - Candidate tag value.
 * @returns {boolean} `true` for primitive tag values.
 */
function isPrimitiveTagValue(value: unknown): boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/**
 * @description Normalizes a tag value to a Sentry tag primitive.
 * @summary Primitive values pass through; arrays of primitives are joined with
 * commas; `null`, `undefined`, and non-primitive values are dropped.
 * @param {unknown} value - Candidate tag value.
 * @returns {any} Normalized tag value or `undefined`.
 */
function normalizeTagValue(value: unknown): any {
  if (isPrimitiveTagValue(value)) return value;
  if (Array.isArray(value) && value.every(isPrimitiveTagValue)) {
    return value.join(",");
  }
  if (value === null || value === undefined) return undefined;
  return undefined;
}

/**
 * @description Normalizes a tag map, dropping empty values.
 * @param {Record<string, unknown>} tags - Raw tag map.
 * @returns {Record<string, any>} Normalized tag map.
 */
function normalizeTags(tags: Record<string, unknown>): Record<string, any> {
  const normalized: Record<string, any> = {};
  Object.keys(tags).forEach((key) => {
    const value = normalizeTagValue(tags[key]);
    if (value !== undefined) normalized[key] = value;
  });
  return normalized;
}

/**
 * @description Sets tags on the Sentry runtime or current scope.
 * @summary Normalizes values first; prefers `runtime.setTags`, then
 * `runtime.setTag`, then the current scope's `setTags`/`setTag`. Errors from
 * the runtime are swallowed and empty tag maps are ignored.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {Record<string, unknown>} tags - Tags to set.
 * @returns {void}
 * @function setSentryTags
 */
export function setSentryTags(
  runtime: SentryRuntimeLike,
  tags: Record<string, unknown>
): void {
  const normalized = normalizeTags(tags);
  if (!Object.keys(normalized).length) return;
  try {
    if (typeof runtime.setTags === "function") {
      runtime.setTags(normalized);
      return;
    }
    if (typeof runtime.setTag === "function") {
      Object.entries(normalized).forEach(([key, value]) => {
        try {
          runtime.setTag?.(key, value);
        } catch {
          return;
        }
      });
      return;
    }
    const scope = currentScopeOf(runtime);
    if (scope) {
      try {
        if (typeof scope.setTags === "function") scope.setTags(normalized);
        else if (typeof scope.setTag === "function") {
          Object.entries(normalized).forEach(([key, value]) => {
            try {
              scope.setTag?.(key, value);
            } catch {
              return;
            }
          });
        }
      } catch {
        return;
      }
    }
  } catch {
    return;
  }
}

/**
 * @description Safely resolves the runtime's current Sentry scope.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @returns {SentryScopeLike | undefined} The current scope or `undefined`.
 */
function currentScopeOf(
  runtime: SentryRuntimeLike
): SentryScopeLike | undefined {
  try {
    if (typeof runtime.getCurrentScope === "function") {
      return runtime.getCurrentScope();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @description Sets a named context on the runtime or current scope.
 * @summary Prefers `runtime.setContext`, falling back to the current scope;
 * runtime errors are swallowed.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {string} name - Context name.
 * @param {Record<string, unknown>} context - Context payload.
 * @returns {void}
 * @function setSentryContext
 */
export function setSentryContext(
  runtime: SentryRuntimeLike,
  name: string,
  context: Record<string, unknown>
): void {
  try {
    if (typeof runtime.setContext === "function") {
      runtime.setContext(name, context);
      return;
    }
    const scope = currentScopeOf(runtime);
    if (scope && typeof scope.setContext === "function") {
      scope.setContext(name, context);
    }
  } catch {
    return;
  }
}

/**
 * @description Adds a breadcrumb to the runtime or current scope.
 * @summary Prefers `runtime.addBreadcrumb`, falling back to the current scope;
 * runtime errors are swallowed.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {SentryBreadcrumb} breadcrumb - Breadcrumb to add.
 * @returns {void}
 * @function addSentryBreadcrumb
 */
export function addSentryBreadcrumb(
  runtime: SentryRuntimeLike,
  breadcrumb: SentryBreadcrumb
): void {
  try {
    if (typeof runtime.addBreadcrumb === "function") {
      runtime.addBreadcrumb(breadcrumb);
      return;
    }
    const scope = currentScopeOf(runtime);
    if (scope && typeof scope.addBreadcrumb === "function") {
      scope.addBreadcrumb(breadcrumb);
    }
  } catch {
    return;
  }
}

/**
 * @description Forwards a structured log message to the Sentry logger.
 * @summary Calls `runtime.logger[level](message, attributes)` when the method
 * exists; silently no-ops when the runtime has no logger or the method throws.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {SentryLogSeverity} level - Sentry logger method name.
 * @param {string} message - Sanitized message.
 * @param {Record<string, unknown>} attributes - Sanitized decaf attributes.
 * @returns {void}
 * @function logSentryMessage
 */
export function logSentryMessage(
  runtime: SentryRuntimeLike,
  level: SentryLogSeverity,
  message: string,
  attributes: Record<string, unknown>
): void {
  try {
    const logger = runtime.logger;
    const method = logger ? logger[level] : undefined;
    if (typeof method === "function") {
      method.call(logger, message, attributes);
    }
  } catch {
    return;
  }
}

/**
 * @description Captures an exception through the Sentry runtime.
 * @summary When `runtime.captureException` is available, the exception is first
 * sanitized via {@link sanitizeSentryException} using the optional
 * `sanitizerOptions`, and only the sanitized clone/value is handed to
 * `runtime.captureException(sanitized, context)`. The live or reconstructed
 * error is never forwarded raw. Errors thrown by the sanitizer or runtime are
 * swallowed.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {unknown} error - Live or reconstructed error value.
 * @param {Record<string, unknown>} context - Capture context (level/tags/extra/contexts/attributes).
 * @param {SentrySanitizerOptions} [sanitizerOptions] - Sanitizer options used for last-mile egress redaction.
 * @returns {void}
 * @function captureSentryException
 */
export function captureSentryException(
  runtime: SentryRuntimeLike,
  error: unknown,
  context: Record<string, unknown>,
  sanitizerOptions?: SentrySanitizerOptions
): void {
  try {
    if (typeof runtime.captureException === "function") {
      runtime.captureException(
        sanitizeSentryException(error, sanitizerOptions),
        context
      );
    }
  } catch {
    return;
  }
}

/**
 * @description Starts an inactive Sentry span.
 * @summary Calls `runtime.startInactiveSpan(options)`; returns `undefined` when
 * the runtime lacks the method or it throws.
 * @param {SentryRuntimeLike} runtime - Target runtime.
 * @param {Record<string, unknown>} options - Span options (`name`, `op`, `attributes`).
 * @returns {SentrySpanLike | undefined} The started span or `undefined`.
 * @function startSentrySpan
 */
export function startSentrySpan(
  runtime: SentryRuntimeLike,
  options: Record<string, unknown>
): SentrySpanLike | undefined {
  try {
    if (typeof runtime.startInactiveSpan === "function") {
      return runtime.startInactiveSpan(options);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @description Sets span attributes with Sentry-compatible value normalization.
 * @summary Drops `null`/`undefined`; keeps strings, numbers, booleans, and
 * arrays of those; stringifies all other values. Prefers `span.setAttributes`
 * and falls back to per-entry `setAttribute`; errors are swallowed.
 * @param {SentrySpanLike} span - Target span.
 * @param {Record<string, unknown>} attributes - Attributes to apply.
 * @returns {void}
 * @function setSentrySpanAttributes
 */
export function setSentrySpanAttributes(
  span: SentrySpanLike,
  attributes: Record<string, unknown>
): void {
  const normalized: Record<string, unknown> = {};
  Object.entries(attributes).forEach(([key, value]) => {
    if (value === undefined || value === null) return;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      normalized[key] = value;
      return;
    }
    if (
      Array.isArray(value) &&
      value.every(
        (entry) =>
          typeof entry === "string" ||
          typeof entry === "number" ||
          typeof entry === "boolean"
      )
    ) {
      normalized[key] = value;
      return;
    }
    normalized[key] = String(value);
  });
  try {
    if (typeof span.setAttributes === "function") {
      span.setAttributes(normalized);
      return;
    }
    if (typeof span.setAttribute === "function") {
      Object.entries(normalized).forEach(([key, value]) => {
        try {
          span.setAttribute?.(key, value);
        } catch {
          return;
        }
      });
    }
  } catch {
    return;
  }
}

/**
 * @description Sets the status of a Sentry span.
 * @summary Calls `span.setStatus(status)`; errors are swallowed.
 * @param {SentrySpanLike} span - Target span.
 * @param {(SentrySpanStatusLike|string)} status - Status code/message or name.
 * @returns {void}
 * @function setSentrySpanStatus
 */
export function setSentrySpanStatus(
  span: SentrySpanLike,
  status: SentrySpanStatusLike | string
): void {
  try {
    if (typeof span.setStatus === "function") span.setStatus(status);
  } catch {
    return;
  }
}

/**
 * @description Ends a Sentry span.
 * @summary Calls `span.end()`; errors are swallowed.
 * @param {SentrySpanLike} span - Span to end.
 * @returns {void}
 * @function endSentrySpan
 */
export function endSentrySpan(span: SentrySpanLike): void {
  try {
    if (typeof span.end === "function") span.end();
  } catch {
    return;
  }
}

/**
 * @description Flushes an explicit runtime with a timeout.
 * @summary Calls `runtime.flush(timeout)` and awaits it when thenable. Missing
 * runtimes, missing `flush` methods, and errors/rejections are ignored so
 * flushing never fails the caller.
 * @param {SentryRuntimeLike | undefined} runtime - Runtime to flush.
 * @param {number} [timeout=2000] - Timeout in milliseconds passed to `flush`.
 * @returns {Promise<void>} Resolves when the flush attempt completes.
 * @function flushSentryRuntimeTo
 */
export async function flushSentryRuntimeTo(
  runtime: SentryRuntimeLike | undefined,
  timeout = 2000
): Promise<void> {
  if (!runtime || typeof runtime.flush !== "function") return;
  try {
    const result = runtime.flush(timeout);
    if (
      result !== null &&
      result !== undefined &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      await Promise.resolve(result);
    }
  } catch {
    return;
  }
}

/**
 * @description Flushes the active or loaded Sentry runtime.
 * @summary Resolves the runtime in order: injected/loaded runtime, explicit
 * runtime, then lazy-loaded `@sentry/node`; then delegates to
 * {@link flushSentryRuntimeTo}. Never rejects.
 * @param {SentryRuntimeLike} [explicitRuntime] - Fallback runtime.
 * @param {number} [timeout=2000] - Timeout in milliseconds.
 * @returns {Promise<void>} Resolves when the flush attempt completes.
 * @function flushSentryRuntime
 */
export async function flushSentryRuntime(
  explicitRuntime?: SentryRuntimeLike,
  timeout = 2000
): Promise<void> {
  const runtime =
    getSentryRuntime() ?? explicitRuntime ?? (await loadSentryRuntime());
  await flushSentryRuntimeTo(runtime, timeout);
}
