/**
 * @namespace nest.pino
 * @description NestJS logging bridge that adapts decaf loggers to the Nest `LoggerService` contract.
 * @summary Groups the `NestLoggerAdapter` and its detection/normalization helpers, which let a single decaf {@link Logger} be handed to Nest without creating a second backend. Lives in the integrations `nest/pino` module so the `@decaf-ts/for-nest` logger bootstrap stays decaf-logging-agnostic by default; opt in with `NestBootstraper.initialize(app).enableLogger(toNestLoggerService(decafLogger))`.
 * @memberOf module:integrations
 */
import type { LoggerService } from "@nestjs/common";
import { Logger, LogMeta } from "@decaf-ts/logging";

type NestLevel = "info" | "error" | "warn" | "debug" | "verbose" | "fatal";

type NestOptionalParams = {
  context?: string;
  error?: Error;
  meta?: LogMeta;
};

/**
 * @description Adapts a decaf {@link Logger} to the NestJS `LoggerService` contract.
 * @summary NestJS calls `log(message, context)`, `error(message, stack, context)` and friends, while decaf exposes `info`, structured `meta` and an `Error`-aware `error`. This adapter maps the Nest call shapes onto decaf without dropping the message, resolving the trailing string as the logger context, preserving an `Error` (or a stack string) and forwarding object params as metadata. It delegates to the exact logger instance it is given, so no second backend is created.
 * @param {Logger} logger - The decaf logger that backs this adapter.
 * @class NestLoggerAdapter
 * @memberOf module:integrations.nest.pino
 * @example
 * // Import from the integrations `nest/pino` entry point
 * import { Logging } from "@decaf-ts/logging";
 * import { NestLoggerAdapter, toNestLoggerService } from "@decaf-ts/integrations/nest/pino";
 *
 * // Wrap an existing decaf logger for Nest
 * const decaf = Logging.for(MyService);
 * const nestLogger = new NestLoggerAdapter(decaf);
 *
 * // Nest-style calls are mapped onto decaf without losing the message
 * nestLogger.log("Service started", "MyService");
 * nestLogger.error("Request failed", new Error("boom"), "MyService");
 *
 * // Or normalize either shape in one step
 * const service = toNestLoggerService(decaf);
 */
export class NestLoggerAdapter implements LoggerService {
  constructor(public readonly logger: Logger) {}

  /**
   * @description Logs an informational message (`LoggerService.log`).
   * @summary Maps Nest's `log(message, context?)` onto decaf `info`. A trailing string is treated as the logger context; objects become metadata; an {@link Error} is preserved.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params: a trailing string is the context, objects are metadata, and an {@link Error} is retained.
   * @return {void}
   */
  log(message: any, ...optionalParams: any[]): void {
    this.emit("info", message, optionalParams);
  }

  /**
   * @description Logs an error message (`LoggerService.error`).
   * @summary Maps Nest's `error(message, stack?, context?)` onto decaf `error`. Per {@link NestLoggerAdapter.parseOptionalParams} the last string is the context and any preceding string is joined into a stack; an {@link Error} instance takes precedence and is forwarded as the error argument.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params in `(stack?, context?)` order, or an {@link Error} plus optional context/metadata.
   * @return {void}
   */
  error(message: any, ...optionalParams: any[]): void {
    this.emit("error", message, optionalParams);
  }

  /**
   * @description Logs a warning message (`LoggerService.warn`).
   * @summary Maps Nest's `warn(message, context?)` onto decaf `warn` using the same optional-param rules as the other methods.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params: a trailing string context, objects as metadata, an {@link Error} preserved.
   * @return {void}
   */
  warn(message: any, ...optionalParams: any[]): void {
    this.emit("warn", message, optionalParams);
  }

  /**
   * @description Logs a debug message (`LoggerService.debug`).
   * @summary Maps Nest's `debug(message, context?)` onto decaf `debug` using the same optional-param rules.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params: a trailing string context, objects as metadata, an {@link Error} preserved.
   * @return {void}
   */
  debug(message: any, ...optionalParams: any[]): void {
    this.emit("debug", message, optionalParams);
  }

  /**
   * @description Logs a verbose message (`LoggerService.verbose`).
   * @summary Maps Nest's `verbose(message, context?)` onto decaf `verbose` using the same optional-param rules.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params: a trailing string context, objects as metadata, an {@link Error} preserved.
   * @return {void}
   */
  verbose(message: any, ...optionalParams: any[]): void {
    this.emit("verbose", message, optionalParams);
  }

  /**
   * @description Logs a fatal message (Nest `fatal`, where supported).
   * @summary Maps a `fatal(message, context?)` call onto decaf `fatal`, preserving the `error`/`meta`/context split used by the error path.
   * @param {*} message - The message to log.
   * @param {...*} optionalParams - Nest optional params: a trailing string context, objects as metadata, an {@link Error} preserved.
   * @return {void}
   */
  fatal(message: any, ...optionalParams: any[]): void {
    this.emit("fatal", message, optionalParams);
  }

  private emit(level: NestLevel, message: any, optionalParams: any[]): void {
    const { context, error, meta } = this.parseOptionalParams(optionalParams);
    const target: Logger = context ? this.logger.for(context) : this.logger;
    const method = (target as unknown as Record<string, (...a: any[]) => void>)[
      level
    ];
    if (level === "error" || level === "fatal") {
      if (error) {
        method.call(target, message, error, meta);
        return;
      }
      if (meta) {
        method.call(target, message, meta);
        return;
      }
      method.call(target, message);
      return;
    }
    method.call(target, message, meta);
  }

  private parseOptionalParams(
    optionalParams: any[]
  ): NestOptionalParams {
    let error: Error | undefined;
    const strings: string[] = [];
    const meta: LogMeta = {};
    for (const param of optionalParams) {
      if (param instanceof Error) {
        if (!error) error = param;
      } else if (typeof param === "string") {
        strings.push(param);
      } else if (param && typeof param === "object") {
        Object.assign(meta, param as LogMeta);
      }
    }
    let context: string | undefined;
    let stack: string | undefined;
    if (strings.length === 1) {
      context = strings[0];
    } else if (strings.length > 1) {
      context = strings[strings.length - 1];
      stack = strings.slice(0, -1).join("\n");
    }
    if (!error && stack) meta.stack = stack;
    return {
      context,
      error,
      meta: Object.keys(meta).length ? meta : undefined,
    };
  }
}

/**
 * @description Detects whether a candidate is a decaf `Logger` (rather than a Nest `LoggerService`).
 * @summary Decaf loggers expose the `for`/`setConfig` API and structured level methods; Nest loggers only expose `log/error/warn/debug`. This lets callers distinguish the two shapes without a cast.
 * @param {unknown} candidate - The value to inspect.
 * @return {boolean} `true` when the candidate looks like a decaf logger.
 * @memberOf module:integrations.nest.pino
 */
export const isDecafLogger = (candidate: unknown): candidate is Logger => {
  if (!candidate || typeof candidate !== "object") return false;
  const asLogger = candidate as Record<string, unknown>;
  return (
    typeof asLogger.for === "function" &&
    typeof asLogger.setConfig === "function" &&
    typeof asLogger.info === "function"
  );
};

/**
 * @description Normalizes a logger argument to a Nest `LoggerService`.
 * @summary A decaf logger is wrapped in a {@link NestLoggerAdapter} (reusing the same instance); a Nest `LoggerService` is returned unchanged.
 * @param {Logger|LoggerService} candidate - The logger to normalize.
 * @return {LoggerService} A Nest-compatible logger service.
 * @memberOf module:integrations.nest.pino
 */
export const toNestLoggerService = (
  candidate: Logger | LoggerService
): LoggerService => {
  if (isDecafLogger(candidate)) {
    return new NestLoggerAdapter(candidate);
  }
  return candidate as LoggerService;
};
