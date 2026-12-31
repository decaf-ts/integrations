import type { LogRecord } from "@decaf-ts/logging";
import { SentryIntegrationId } from "./constants";
import { processSentryRecord } from "./mapper";
import { resolveSentryOptions } from "./options";
import { flushSentryRuntime } from "./runtime";
import type { SentryTransportOptions } from "./types";

/**
 * @description Record-aware decaf logging transport that forwards records to Sentry.
 * @summary Implements the logging `LogRecordTransport` contract (`id`,
 * `log(record)`, `flush`, `close`) with the default id `"decaf-sentry"`. Each
 * record is mapped per A5.4: one Sentry log line, action records log at info
 * plus a breadcrumb, and only error-class records with a live (or explicitly
 * reconstructed) `Error` produce one `captureException` call. Info/warn/actions
 * never capture. The real `Error` instance from `record.error` is passed
 * unchanged across direct, MiniLogger, Pino, and Winston record-aware
 * dispatch; native Sentry `pinoIntegration`/`createSentryWinstonTransport`
 * bridges must not be enabled alongside this transport.
 * @class SentryTransport
 * @example
 * ```ts
 * import { Logging } from "@decaf-ts/logging";
 * import { SentryTransport } from "@decaf-ts/integrations/sentry";
 *
 * const transport = new SentryTransport({ id: "decaf-sentry" });
 * Logging.setConfig({ transports: [transport] });
 * Logging.for("orders").error(new Error("boom"));
 * await transport.flush();
 * ```
 */
export class SentryTransport {
  /** Stable transport id used by logging deduplication (default `"decaf-sentry"`). */
  readonly id: string;
  /** Per-instance Sentry options merged over process-global options. */
  protected readonly options?: SentryTransportOptions;

  /**
   * @description Creates a record-aware Sentry transport.
   * @param {SentryTransportOptions} [options] - Transport and Sentry options.
   */
  constructor(options?: SentryTransportOptions) {
    this.id = options?.id || SentryIntegrationId;
    this.options = options;
  }

  /**
   * @description Processes one normalized log record.
   * @summary No-op when resolved `enabled === false`; otherwise maps and
   * forwards the record (log, optional action breadcrumb, at most one
   * exception capture for error-class records). Never throws.
   * @param {LogRecord} record - Normalized decaf log record.
   * @returns {void}
   */
  log(record: LogRecord): void {
    const options = resolveSentryOptions(this.options);
    if (options.enabled === false) return;
    processSentryRecord(record, options);
  }

  /**
   * @description Flushes the Sentry runtime.
   * @summary Resolves the configured or loaded runtime and calls `flush` with
   * the shim's default timeout; never rejects.
   * @returns {Promise<void>} Promise that settles after the flush attempt.
   */
  flush(): Promise<void> {
    const options = resolveSentryOptions(this.options);
    return flushSentryRuntime(options.runtime);
  }

  /**
   * @description Closes the transport.
   * @summary Alias of {@link SentryTransport.flush}; closes by flushing the
   * Sentry runtime.
   * @returns {Promise<void>} Promise that settles after the flush attempt.
   */
  close(): Promise<void> {
    return this.flush();
  }
}

/**
 * @description Creates a record-aware {@link SentryTransport}.
 * @summary Convenience factory equivalent to `new SentryTransport(options)`.
 * @param {SentryTransportOptions} [options] - Transport and Sentry options.
 * @returns {SentryTransport} A new transport instance.
 * @function createSentryTransport
 */
export function createSentryTransport(
  options?: SentryTransportOptions
): SentryTransport {
  return new SentryTransport(options);
}
