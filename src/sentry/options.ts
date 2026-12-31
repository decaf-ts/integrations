import { SentryDefaultRedactionReplacement } from "./constants";
import type { SentryOptions, SentrySanitizerOptions } from "./types";

let globalSentryOptions: SentryOptions = {};

/**
 * @description Merges a base option set with an override.
 * @summary Performs a shallow spread and additionally merges the nested
 * `sanitizer` object so partial sanitizer overrides keep base keys. Does not
 * mutate either input.
 * @param {SentryOptions} base - Base options.
 * @param {SentryOptions} [override] - Options that take precedence.
 * @returns {SentryOptions} A new merged options object.
 */
function mergeOptions(
  base: SentryOptions,
  override?: SentryOptions
): SentryOptions {
  if (!override) return { ...base };
  const merged: SentryOptions = { ...base, ...override };
  if (base.sanitizer || override.sanitizer) {
    merged.sanitizer = {
      ...(base.sanitizer || {}),
      ...(override.sanitizer || {}),
    };
  }
  return merged;
}

/**
 * @description Merges options into the process-global Sentry configuration.
 * @summary Used by {@link installSentry} and
 * {@link installSentryExtensions} so install-time options apply to all Sentry
 * surfaces. The `redaction` alias is folded into the global `sanitizer`
 * object; later calls merge over earlier values. Returns the resulting
 * process-global options object.
 * @param {SentryOptions} [options] - Options to merge into the global state.
 * @returns {SentryOptions} The current process-global Sentry options.
 * @function configureSentry
 */
export function configureSentry(options?: SentryOptions): SentryOptions {
  if (options) {
    globalSentryOptions = mergeOptions(globalSentryOptions, options);
    if (options.redaction) {
      globalSentryOptions.sanitizer = {
        ...(globalSentryOptions.sanitizer || {}),
        ...options.redaction,
      };
    }
  }
  return globalSentryOptions;
}

/**
 * @description Returns the live process-global Sentry options object.
 * @summary Callers must treat the returned object as read-only; mutate it only
 * through {@link configureSentry}.
 * @returns {SentryOptions} The current global options object (not a copy).
 * @function getSentryOptions
 */
export function getSentryOptions(): SentryOptions {
  return globalSentryOptions;
}

/**
 * @description Resolves effective options for a Sentry surface call.
 * @summary Merges the process-global options with a per-instance override; the
 * override wins field by field and nested `sanitizer` objects are merged.
 * @param {SentryOptions} [override] - Per-call or per-instance options.
 * @returns {SentryOptions} A new effective options object.
 * @function resolveSentryOptions
 */
export function resolveSentryOptions(override?: SentryOptions): SentryOptions {
  return mergeOptions(globalSentryOptions, override);
}

/**
 * @description Clears the process-global Sentry options.
 * @summary Used by {@link resetSentryState}; unsets install-time and
 * configure-time options.
 * @returns {void}
 * @function resetSentryOptions
 */
export function resetSentryOptions(): void {
  globalSentryOptions = {};
}

/**
 * @description Resolves sanitizer options with replacement precedence.
 * @summary Merges `redaction` then `sanitizer` (sanitizer wins), then chooses
 * the replacement marker in this order: merged `replacement`, top-level
 * `options.replacement`, then `"[REDACTED]"`.
 * @param {SentryOptions} [options] - Effective options to resolve.
 * @returns {SentrySanitizerOptions} Sanitizer options including a resolved
 * `replacement`.
 * @function sanitizerOptionsOf
 */
export function sanitizerOptionsOf(
  options?: SentryOptions
): SentrySanitizerOptions {
  const merged = {
    ...(options?.redaction || {}),
    ...(options?.sanitizer || {}),
  };
  const replacement =
    merged.replacement ??
    options?.replacement ??
    SentryDefaultRedactionReplacement;
  const preservedRedactions = [
    ...(Array.isArray(options?.redaction?.preservedRedactions)
      ? options.redaction.preservedRedactions
      : []),
    ...(Array.isArray(options?.sanitizer?.preservedRedactions)
      ? options.sanitizer.preservedRedactions
      : []),
  ];
  return {
    ...merged,
    ...(preservedRedactions.length ? { preservedRedactions } : {}),
    replacement,
  };
}
