import type { LogRecord } from "@decaf-ts/logging";
import {
  SentryAttributes,
  SentryDefaultRedactionReplacement,
  SentryLevelMap,
} from "./constants";
import {
  addSentryBreadcrumb,
  captureSentryException,
  logSentryMessage,
  runWithSentryRuntime,
} from "./runtime";
import {
  sanitizeSentryAttributes,
  sanitizeSentryStack,
  sanitizeSentryString,
} from "./sanitizer";
import type {
  SentryDecafLevel,
  SentryLevelMapping,
  SentryOptions,
  SentryRuntimeLike,
  SentrySanitizerOptions,
} from "./types";

/**
 * @description Subset of logging config inspected while mapping a record.
 * @typedef {Object} DecafConfigWithRedaction
 * @property {string} [contextSeparator] - Separator used to join context segments (default `.`).
 * @property {{replacement?: string}} [redaction] - Logging redaction settings carrying the configured marker.
 */
type DecafConfigWithRedaction = {
  contextSeparator?: string;
  redaction?: { replacement?: string };
};

/**
 * @description Reads the logging configuration snapshot embedded in a record.
 * @param {LogRecord} record - Normalized log record.
 * @returns {DecafConfigWithRedaction} The record configuration subset.
 */
function configOf(record: LogRecord): DecafConfigWithRedaction {
  return (record.config || {}) as unknown as DecafConfigWithRedaction;
}

/**
 * @description Detects a real `Error` instance.
 * @summary Accepts values that are `instanceof Error` or carry the native
 * `[object Error]` tag (cross-realm errors). This determines whether the live
 * error stays on `LogRecord.error` instead of reconstructing one from serialized
 * fields; egress to `captureException` is always a sanitized clone.
 * @param {unknown} value - Candidate value.
 * @returns {boolean} `true` for a live/realm `Error`.
 */
function isRealError(value: unknown): value is Error {
  if (value instanceof Error) return true;
  return Object.prototype.toString.call(value) === "[object Error]";
}

/**
 * @description Maps a decaf level to Sentry logger/capture behavior per A5.4.
 * @summary `fatal` → `fatal` + capture; `critical` and `error` → `error` +
 * capture; `warn` → `warn`; `info` → `info`; `verbose`/`debug`/`benchmark` →
 * `debug`; `trace`/`silly` → `trace`. Unknown levels fall back to
 * `{ logger: "info", capture: false }`. The original decaf label is always
 * carried in `decaf.level`.
 * @param {SentryDecafLevel} level - Decaf log level string.
 * @returns {SentryLevelMapping} Sentry logger name and capture flag.
 * @function mapDecafLevelToSentry
 */
export function mapDecafLevelToSentry(
  level: SentryDecafLevel
): SentryLevelMapping {
  const mapped = SentryLevelMap[String(level)];
  return mapped || { logger: "info", capture: false };
}

/**
 * @description Reports whether a decaf level captures exceptions.
 * @param {SentryDecafLevel} level - Decaf log level string.
 * @returns {boolean} `true` only for mapped error-class levels.
 * @function shouldCaptureSentryLevel
 */
export function shouldCaptureSentryLevel(level: SentryDecafLevel): boolean {
  return mapDecafLevelToSentry(level).capture;
}

/**
 * @description Resolves sanitizer options for one log record.
 * @summary Merges `options.redaction` then `options.sanitizer` (sanitizer
 * wins), resolves the replacement marker in precedence order: merged
 * `replacement` → `options.replacement` → non-empty logging
 * `config.redaction.replacement` → `"[REDACTED]"`. `preservedRedactions`
 * always includes `"[REDACTED]"` and the logging replacement so already
 * redacted values pass through unchanged, plus any configured preserved
 * markers. This is why the sanitizer respects logging redaction and never
 * un-redacts.
 * @param {LogRecord} record - Normalized record providing logging redaction config.
 * @param {SentryOptions} [options] - Sentry-specific options.
 * @returns {SentrySanitizerOptions} Effective sanitizer options.
 * @function resolveSentrySanitizerOptions
 */
export function resolveSentrySanitizerOptions(
  record: LogRecord,
  options?: SentryOptions
): SentrySanitizerOptions {
  const loggingReplacement = configOf(record).redaction?.replacement;
  const mergedOptions = {
    ...(options?.redaction || {}),
    ...(options?.sanitizer || {}),
  };
  const replacement =
    mergedOptions.replacement ??
    options?.replacement ??
    (typeof loggingReplacement === "string" && loggingReplacement.length
      ? loggingReplacement
      : undefined) ??
    SentryDefaultRedactionReplacement;
  const preserved = new Set<string>([SentryDefaultRedactionReplacement]);
  if (typeof loggingReplacement === "string" && loggingReplacement.length) {
    preserved.add(loggingReplacement);
  }
  const configuredPreserved = [
    ...(Array.isArray(options?.redaction?.preservedRedactions)
      ? options.redaction.preservedRedactions
      : []),
    ...(Array.isArray(options?.sanitizer?.preservedRedactions)
      ? options.sanitizer.preservedRedactions
      : []),
  ];
  configuredPreserved.forEach((marker) => {
    if (typeof marker === "string" && marker.length) preserved.add(marker);
  });
  return {
    ...mergedOptions,
    replacement,
    preservedRedactions: Array.from(preserved),
  };
}

/**
 * @description Converts a scalar value to a sanitized string.
 * @summary Sanitizes strings; stringifies numbers, booleans, and bigints;
 * returns `undefined` for objects/other values.
 * @param {unknown} value - Candidate scalar.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @returns {string | undefined} Sanitized scalar string or `undefined`.
 */
function sanitizeScalarString(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): string | undefined {
  if (typeof value === "string") return sanitizeSentryString(value, sanitizer);
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return undefined;
}

/**
 * @description Sanitizes a code-like scalar while preserving its primitive type.
 * @summary Strings are pattern-sanitized; numbers and booleans are preserved
 * unchanged; bigints become strings; other values return `undefined`.
 * @param {unknown} value - Candidate code.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @returns {(string|number|boolean|undefined)} Sanitized code or `undefined`.
 */
function sanitizeCodeValue(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): string | number | boolean | undefined {
  if (typeof value === "string") return sanitizeSentryString(value, sanitizer);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  return undefined;
}

/**
 * @description Extracts a safe identity value from a user/tenant-ish value.
 * @summary Scalars are sanitized; objects use the first readable scalar among
 * `id`, `sub`, `username`, `name`, and `code`. Object payloads are never copied.
 * @param {unknown} value - Candidate identity value.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @returns {string | undefined} Sanitized identity string or `undefined`.
 */
function pickIdentityValue(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): string | undefined {
  if (!value || typeof value !== "object") {
    return sanitizeScalarString(value, sanitizer);
  }
  const candidate = value as Record<string, unknown>;
  for (const field of ["id", "sub", "username", "name", "code"]) {
    try {
      const entry = candidate[field];
      const scalar = sanitizeScalarString(entry, sanitizer);
      if (scalar !== undefined) return scalar;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * @description Builds sanitized `decaf.*` attributes for one log record.
 * @summary Copies sanitized user metadata (non-`decaf.*` keys), then adds:
 * `decaf.level` (original level), `decaf.context` (joined segments using the
 * configured separator, default `.`), `decaf.correlation_id` when present,
 * `decaf.error_code`, sanitized `decaf.error_name`, sanitized `decaf.app`,
 * `decaf.action` plus `decaf.action_code` when `record.action` is set,
 * `decaf.user` and `decaf.tenant` extracted from metadata (`organization`
 * preferred over `tenant`), sanitized `decaf.stack` only when no live `Error`
 * is attached, and `decaf.reconstructed: true` when the record error was
 * reconstructed from serialized fields. Reserved envelope keys and sensitive
 * keys are handled by the sanitizer.
 * @param {LogRecord} record - Normalized log record.
 * @param {SentryOptions} [options] - Sentry options.
 * @param {{reconstructed?: boolean}} [flags] - Mapping flags.
 * @returns {Record<string, unknown>} Sanitized attribute map.
 * @function buildSentryAttributes
 */
export function buildSentryAttributes(
  record: LogRecord,
  options?: SentryOptions,
  flags?: { reconstructed?: boolean }
): Record<string, unknown> {
  const sanitizer = resolveSentrySanitizerOptions(record, options);
  const rawMeta =
    record.meta && typeof record.meta === "object" ? record.meta : undefined;
  const metadata = sanitizeSentryAttributes(rawMeta, sanitizer);
  const attributes: Record<string, unknown> = {};
  Object.entries(metadata).forEach(([key, value]) => {
    if (!key.startsWith("decaf.")) attributes[key] = value;
  });

  if (record.level !== undefined) {
    attributes[SentryAttributes.level] = String(record.level);
  }
  if (Array.isArray(record.context) && record.context.length) {
    const separator = configOf(record).contextSeparator || ".";
    attributes[SentryAttributes.context] = sanitizeSentryString(
      record.context.join(separator),
      sanitizer
    );
  }
  if (record.correlationId !== undefined) {
    const correlation = sanitizeScalarString(
      record.correlationId,
      sanitizer
    );
    if (correlation !== undefined) {
      attributes[SentryAttributes.correlationId] = correlation;
    }
  }
  if (record.errorCode !== undefined) {
    const errorCode = sanitizeCodeValue(record.errorCode, sanitizer);
    if (errorCode !== undefined) {
      attributes[SentryAttributes.errorCode] = errorCode;
    }
  }
  if (record.errorName !== undefined) {
    attributes[SentryAttributes.errorName] = sanitizeSentryString(
      String(record.errorName),
      sanitizer
    );
  }
  if (record.app !== undefined && record.app !== null) {
    const app = sanitizeScalarString(record.app, sanitizer);
    if (app !== undefined) attributes[SentryAttributes.app] = app;
  }
  if (record.action !== undefined) {
    attributes[SentryAttributes.action] = sanitizeSentryString(
      String(record.action),
      sanitizer
    );
    if (record.actionCode !== undefined) {
      const actionCode = sanitizeCodeValue(record.actionCode, sanitizer);
      if (actionCode !== undefined) {
        attributes[SentryAttributes.actionCode] = actionCode;
      }
    }
  }
  if (rawMeta) {
    let user: unknown;
    let tenant: unknown;
    try {
      user = rawMeta.user;
    } catch {
      user = undefined;
    }
    try {
      tenant = rawMeta.organization ?? rawMeta.tenant;
    } catch {
      tenant = undefined;
    }
    const safeUser = pickIdentityValue(user, sanitizer);
    if (safeUser !== undefined) attributes[SentryAttributes.user] = safeUser;
    const safeTenant = pickIdentityValue(tenant, sanitizer);
    if (safeTenant !== undefined) {
      attributes[SentryAttributes.tenant] = safeTenant;
    }
  }
  if (!isRealError(record.error) && record.stack !== undefined) {
    const stack = sanitizeSentryStack(record.stack, sanitizer);
    if (stack !== undefined) attributes[SentryAttributes.stack] = stack;
  }
  if (flags?.reconstructed) {
    attributes[SentryAttributes.reconstructed] = true;
  }
  return attributes;
}

/**
 * @description Extracts serialized error fields from a non-Error source.
 * @summary Requires a non-Error object with non-empty string `name`,
 * `message`, and `stack` fields; returns `undefined` otherwise (or when a
 * getter throws).
 * @param {unknown} source - Candidate serialized error object.
 * @returns {{name: string, message: string, stack: string} | undefined} The
 * serialized fields or `undefined`.
 */
function serializedFieldsFrom(
  source: unknown
): { name: string; message: string; stack: string } | undefined {
  if (!source || typeof source !== "object" || source instanceof Error) {
    return undefined;
  }
  const candidate = source as Record<string, unknown>;
  let name: unknown;
  let message: unknown;
  let stack: unknown;
  try {
    name = candidate.name;
    message = candidate.message;
    stack = candidate.stack;
  } catch {
    return undefined;
  }
  if (
    typeof name !== "string" ||
    !name.length ||
    typeof message !== "string" ||
    !message.length ||
    typeof stack !== "string"
  ) {
    return undefined;
  }
  return { name, message, stack };
}

/**
 * @description Finds serialized error fields in a record.
 * @summary Searches, in order: `record.meta.err`/`record.meta.error`,
 * `record.err`/`record.error`, the record itself for `name`/`message`/`stack`,
 * and finally `errorName` + (`errorMessage` or `message`) + `stack`. Returns
 * `undefined` unless complete serialized fields exist; it never derives an
 * error from formatted message text alone.
 * @param {LogRecord} record - Normalized log record.
 * @returns {{name: string, message: string, stack: string} | undefined} The
 * serialized fields or `undefined`.
 */
function serializedErrorSource(
  record: LogRecord
): { name: string; message: string; stack: string } | undefined {
  const meta = record.meta as Record<string, unknown> | undefined;
  const sources: unknown[] = [];
  if (meta) {
    try {
      sources.push(meta.err, meta.error);
    } catch {
      return undefined;
    }
  }
  sources.push(
    (record as unknown as Record<string, unknown>).err,
    (record as unknown as Record<string, unknown>).error
  );
  for (const source of sources) {
    const fields = serializedFieldsFrom(source);
    if (fields) return fields;
  }
  const recordAsSource = serializedFieldsFrom(record);
  if (recordAsSource) return recordAsSource;
  const errorName = record.errorName;
  const stack = record.stack;
  const message =
    (record as unknown as { errorMessage?: unknown }).errorMessage ??
    record.message;
  if (
    typeof errorName === "string" &&
    errorName.length &&
    typeof message === "string" &&
    message.length &&
    typeof stack === "string"
  ) {
    return { name: errorName, message, stack };
  }
  return undefined;
}

/**
 * @description Reconstructs an `Error` only from complete serialized fields.
 * @summary Returns `undefined` when `record.error` is already a real `Error` or
 * when {@link serializedErrorSource} cannot find non-empty serialized
 * `name`/`message`/`stack` fields. Otherwise creates a sanitized `Error` with
 * sanitized name/message/stack and copies `record.errorCode` to `code`, marking
 * the result `reconstructed: true`. This is a reconstruct-only fallback for
 * native serialized paths (for example Pino/Winston native transports or
 * `pinoIntegration`/`createSentryWinstonTransport`); formatted text alone is
 * never turned into a synthetic `Error`.
 * @param {LogRecord} record - Normalized log record.
 * @param {SentryOptions} [options] - Sentry options.
 * @returns {{error: Error, reconstructed: true} | undefined} Reconstructed
 * error or `undefined`.
 * @function reconstructSerializedError
 */
export function reconstructSerializedError(
  record: LogRecord,
  options?: SentryOptions
): { error: Error; reconstructed: true } | undefined {
  if (isRealError(record.error)) return undefined;
  const fields = serializedErrorSource(record);
  if (!fields) return undefined;
  const sanitizer = resolveSentrySanitizerOptions(record, options);
  try {
    const error = new Error(sanitizeSentryString(fields.message, sanitizer));
    error.name = sanitizeSentryString(fields.name, sanitizer);
    error.stack = sanitizeSentryString(fields.stack, sanitizer);
    const sourceCode = sanitizeCodeValue(
      (record as unknown as { errorCode?: unknown }).errorCode,
      sanitizer
    );
    if (sourceCode !== undefined) {
      (error as Error & { code?: unknown }).code = sourceCode;
    }
    return { error, reconstructed: true };
  } catch {
    return undefined;
  }
}

/**
 * @description Builds Sentry tags from `decaf.*` attributes.
 * @summary Keeps primitive `decaf.*` values and joins arrays of primitives
 * with commas; other keys/types are omitted.
 * @param {Record<string, unknown>} attributes - Sanitized attributes.
 * @returns {Record<string, any>} Tag map.
 */
function buildTags(attributes: Record<string, unknown>): Record<string, any> {
  const tags: Record<string, any> = {};
  Object.entries(attributes).forEach(([key, value]) => {
    if (!key.startsWith("decaf.")) return;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      tags[key] = value;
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
      tags[key] = value.join(",");
    }
  });
  return tags;
}

/**
 * @description Builds the context passed to `captureException`.
 * @summary Includes `level`, `tags` derived from `decaf.*` attributes, sanitized
 * metadata as `extra`, all attributes under both `contexts.decaf` and
 * `attributes`.
 * @param {Record<string, unknown>} attributes - Sanitized attributes.
 * @param {Record<string, unknown>} metadata - Sanitized record metadata.
 * @param {string} level - Sentry logger level name.
 * @returns {Record<string, unknown>} Capture context.
 */
function buildCaptureContext(
  attributes: Record<string, unknown>,
  metadata: Record<string, unknown>,
  level: string
): Record<string, unknown> {
  return {
    level,
    tags: buildTags(attributes),
    extra: { ...metadata },
    contexts: { decaf: { ...attributes } },
    attributes: { ...attributes },
  };
}

/**
 * @description Maps and forwards one record to a resolved Sentry runtime.
 * @summary No-op when `enabled === false`. Action records (`record.action !==
 * undefined`) are logged at `info` with attributes and, unless
 * `breadcrumbs === false`, add a `decaf.action` breadcrumb; they never capture.
 * Other records map their level per A5.4, emit one Sentry log line, and — only
 * for capturing levels when `captureErrors !== false` — capture exactly once.
 * The live `Error` stays on `LogRecord.error` and is never handed to
 * `captureException` raw: when `record.error` is present it is used as the
 * capture source, otherwise a serialized error is reconstructed via
 * {@link reconstructSerializedError} when complete fields exist. In both cases
 * egress goes through {@link captureSentryException}, which sanitizes the
 * exception into a detached clone via `sanitizeSentryException` using the
 * resolved sanitizer options. When neither source exists no exception is
 * captured (never a synthetic `Error` from formatted text).
 * @param {SentryRuntimeLike} runtime - Resolved Sentry runtime.
 * @param {LogRecord} record - Normalized record.
 * @param {SentryOptions} [options] - Effective Sentry options.
 * @returns {void}
 */
function processWithRuntime(
  runtime: SentryRuntimeLike,
  record: LogRecord,
  options?: SentryOptions
): void {
  if (options?.enabled === false) return;
  const sanitizer = resolveSentrySanitizerOptions(record, options);
  const isAction = record.action !== undefined;

  if (isAction) {
    const attributes = buildSentryAttributes(record, options);
    const message = sanitizeSentryString(
      (record.filteredMessage ?? record.action ?? "").toString() ||
        String(record.action),
      sanitizer
    );
    logSentryMessage(runtime, "info", message, attributes);
    if (options?.breadcrumbs !== false) {
      addSentryBreadcrumb(runtime, {
        category: "decaf.action",
        level: "info",
        message,
        data: { ...attributes },
      });
    }
    return;
  }

  const level = record.level ?? "info";
  const mapping = mapDecafLevelToSentry(level);
  const hasLiveError = isRealError(record.error);
  let reconstructedError: Error | undefined;
  let reconstructed = false;
  if (
    mapping.capture &&
    options?.captureErrors !== false &&
    !hasLiveError
  ) {
    const restored = reconstructSerializedError(record, options);
    if (restored) {
      reconstructedError = restored.error;
      reconstructed = true;
    }
  }
  const attributes = buildSentryAttributes(record, options, { reconstructed });
  const metadata = sanitizeSentryAttributes(
    record.meta && typeof record.meta === "object" ? record.meta : undefined,
    sanitizer
  );
  const message = sanitizeSentryString(
    (record.filteredMessage ?? record.message ?? "").toString(),
    sanitizer
  );
  logSentryMessage(runtime, mapping.logger, message, attributes);

  if (!mapping.capture || options?.captureErrors === false) return;

  const captureTarget = hasLiveError
    ? (record.error as Error)
    : reconstructedError;
  if (!captureTarget) return;

  const captureContext = buildCaptureContext(
    attributes,
    metadata,
    mapping.logger
  );
  captureSentryException(runtime, captureTarget, captureContext, sanitizer);
}

/**
 * @description Processes a normalized log record for Sentry.
 * @summary Resolves the runtime (active/injected/loaded through
 * {@link runWithSentryRuntime}, falling back to `runtime` or
 * `options.runtime`) and maps the record. When no runtime is available the
 * operation is queued by the shim and replayed later; errors never escape.
 * @param {LogRecord} record - Normalized log record.
 * @param {SentryOptions} [options] - Effective Sentry options.
 * @param {SentryRuntimeLike} [runtime] - Explicit runtime fallback.
 * @returns {void}
 * @function processSentryRecord
 */
export function processSentryRecord(
  record: LogRecord,
  options?: SentryOptions,
  runtime?: SentryRuntimeLike
): void {
  runWithSentryRuntime(
    (resolved) => processWithRuntime(resolved, record, options),
    runtime ?? options?.runtime
  );
}

/**
 * @description Processes a record against an explicit runtime without queuing.
 * @summary Directly invokes the mapping path with the given runtime; used by
 * callers/tests that already hold a runtime and want synchronous delivery.
 * @param {SentryRuntimeLike} runtime - Runtime to forward to.
 * @param {LogRecord} record - Normalized log record.
 * @param {SentryOptions} [options] - Effective Sentry options.
 * @returns {void}
 * @function processSentryRecordWithRuntime
 */
export function processSentryRecordWithRuntime(
  runtime: SentryRuntimeLike,
  record: LogRecord,
  options?: SentryOptions
): void {
  processWithRuntime(runtime, record, options);
}

