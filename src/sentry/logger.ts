import { MiniLogger } from "@decaf-ts/logging";
import type {
  Logger,
  LoggerFactory,
  LoggingConfig,
  LogRecord,
} from "@decaf-ts/logging";
import { processSentryRecord } from "./mapper";
import { resolveSentryOptions } from "./options";
import { flushSentryRuntime } from "./runtime";
import type { SentryOptions } from "./types";

/**
 * @description Decaf `MiniLogger` subclass that forwards normalized records to Sentry.
 * @summary Resolves effective options (process-global merged with its own
 * options), skips emission when `enabled === false`, and delegates each record
 * to {@link processSentryRecord}. Error-class records preserve the live
 * `record.error` instance for `captureException`; info/warn records only log;
 * action records log at info and add a breadcrumb. `flush` and `close` ask the
 * Sentry runtime to flush buffered events.
 * @class SentryLogger
 * @extends MiniLogger
 * @example
 * ```ts
 * import { Logging } from "@decaf-ts/logging";
 * import { SentryFactory } from "@decaf-ts/integrations/sentry";
 *
 * Logging.setFactory(SentryFactory);
 * const log = Logging.for("orders");
 * log.error(new Error("boom"));
 * ```
 */
export class SentryLogger extends MiniLogger {
  /** Per-instance Sentry options merged over the process-global options. */
  protected readonly sentryOptions?: SentryOptions;

  /**
   * @description Creates a Sentry-backed MiniLogger.
   * @param {string} [context] - Logger context name.
   * @param {Partial<LoggingConfig>} [conf] - Per-logger logging configuration.
   * @param {SentryOptions} [options] - Per-logger Sentry options.
   */
  constructor(
    context?: string,
    conf?: Partial<LoggingConfig>,
    options?: SentryOptions
  ) {
    super(context, conf);
    this.sentryOptions = options;
  }

  /**
   * @description Emits one normalized record to Sentry.
   * @summary No-op when resolved `enabled === false`; otherwise runs the
   * record through the mapper (log, breadcrumb, and at most one exception
   * capture).
   * @param {LogRecord} record - The normalized record built by `MiniLogger`.
   * @returns {void}
   */
  protected override emit(record: LogRecord): void {
    const options = resolveSentryOptions(this.sentryOptions);
    if (options.enabled === false) return;
    processSentryRecord(record, options);
  }

  /**
   * @description Flushes the Sentry runtime.
   * @summary Calls `runtime.flush` when available. With a callback, invokes it
   * after the flush settles and returns `void`; without a callback, returns the
   * flush promise.
   * @param {(err?: Error) => void} [cb] - Optional Node-style flush callback.
   * @returns {void | Promise<void>} The flush promise when no callback is supplied.
   */
  override flush(cb?: (err?: Error) => void): void | Promise<void> {
    const options = resolveSentryOptions(this.sentryOptions);
    const flushed = flushSentryRuntime(options.runtime);
    if (cb) {
      void flushed.then(() => cb());
      return;
    }
    return flushed;
  }

  /**
   * @description Closes the logger and starts a background Sentry flush.
   * @summary Fire-and-forget: does not await the runtime flush and does not
   * throw.
   * @returns {void}
   */
  override close(): void {
    const options = resolveSentryOptions(this.sentryOptions);
    void flushSentryRuntime(options.runtime);
  }
}

/**
 * @description Logging factory that creates {@link SentryLogger} instances.
 * @summary Install it once with `Logging.setFactory(SentryFactory)` (or through
 * {@link installSentryLogger}). Uses the logging configuration passed by
 * `Logging`, not per-instance Sentry options.
 * @constant
 * @type {LoggerFactory}
 * @example
 * ```ts
 * import { Logging } from "@decaf-ts/logging";
 * import { SentryFactory } from "@decaf-ts/integrations/sentry";
 *
 * Logging.setFactory(SentryFactory);
 * Logging.for("orders").info("created", { orderId: 1 });
 * ```
 */
export const SentryFactory: LoggerFactory = (
  object?: string,
  config?: Partial<LoggingConfig>
): Logger => new SentryLogger(object, config) as unknown as Logger;

/**
 * @description Context input accepted by {@link createSentryLogger}.
 * @summary A literal name, an instantiated object (uses its constructor name),
 * a function, or a constructor; functions/constructors use `.name`.
 * @typedef {(string|object|Function)} SentryLoggerContext
 */
type SentryLoggerContext =
  | string
  | object
  | ((...args: any[]) => any)
  | (new (...args: any[]) => any);

/**
 * @description Creates a standalone {@link SentryLogger}.
 * @summary Resolves the logger context name from a string, class/function name,
 * or object constructor name, then returns a new `SentryLogger` configured with
 * the supplied logging config and Sentry options. This does not install the
 * factory globally.
 * @param {SentryLoggerContext} [context] - Logger context or name source.
 * @param {Partial<LoggingConfig>} [config] - Per-logger logging configuration.
 * @param {SentryOptions} [options] - Per-logger Sentry options.
 * @returns {SentryLogger} The new logger instance.
 * @function createSentryLogger
 * @example
 * ```ts
 * import { createSentryLogger } from "@decaf-ts/integrations/sentry";
 *
 * const log = createSentryLogger("orders", undefined, { enabled: true });
 * log.warn("late shipment", { orderId: 7 });
 * ```
 */
export function createSentryLogger(
  context?: SentryLoggerContext,
  config?: Partial<LoggingConfig>,
  options?: SentryOptions
): SentryLogger {
  const contextName =
    typeof context === "string"
      ? context
      : typeof context === "function"
        ? context.name
        : context && typeof context === "object"
          ? (context as { constructor?: { name?: string } }).constructor?.name
          : undefined;
  return new SentryLogger(contextName, config, options);
}
