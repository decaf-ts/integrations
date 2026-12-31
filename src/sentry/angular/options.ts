import { getSentryOptions } from "../options";
import type { DecafSentryAngularOptions } from "./types";

let globalEnabled: boolean | undefined;

/**
 * @description Sets the process-global Angular Sentry enabled override.
 * @summary Passing `undefined` clears the override so resolution falls back to
 * the core Sentry enabled flag and treats the Angular bridge as enabled.
 * @param {boolean} [enabled] - Explicit enabled state, or `undefined` to clear it.
 * @returns {void}
 * @function setDecafSentryAngularEnabled
 */
export function setDecafSentryAngularEnabled(enabled?: boolean): void {
  globalEnabled = enabled;
}

/**
 * @description Returns the process-global Angular Sentry enabled override.
 * @summary `undefined` means no explicit Angular-level override is set.
 * @returns {boolean | undefined} The stored override, if any.
 * @function getDecafSentryAngularEnabled
 */
export function getDecafSentryAngularEnabled(): boolean | undefined {
  return globalEnabled;
}

/**
 * @description Stores global Angular Sentry options used by the DI token factory.
 * @summary Only the `enabled` field is retained in the global state; when
 * `options` is omitted the override is cleared.
 * @param {DecafSentryAngularOptions} [options] - Options whose `enabled` value is stored.
 * @returns {void}
 * @function setDecafSentryAngularGlobalOptions
 */
export function setDecafSentryAngularGlobalOptions(
  options?: DecafSentryAngularOptions
): void {
  globalEnabled = options?.enabled;
}

/**
 * @description Returns the global Angular Sentry options for the DI token factory.
 * @summary Returns an empty object when no enabled override was stored, or
 * `{ enabled }` when one was.
 * @returns {DecafSentryAngularOptions} The global options snapshot.
 * @function getDecafSentryAngularGlobalOptions
 */
export function getDecafSentryAngularGlobalOptions(): DecafSentryAngularOptions {
  return globalEnabled === undefined ? {} : { enabled: globalEnabled };
}

/**
 * @description Clears the process-global Angular Sentry options and override.
 * @summary Used by {@link resetDecafSentryAngularState} to restore defaults.
 * @returns {void}
 * @function resetDecafSentryAngularOptions
 */
export function resetDecafSentryAngularOptions(): void {
  globalEnabled = undefined;
}

/**
 * @description Resolves effective Angular Sentry options.
 * @summary The bridge is enabled only when both the core Sentry options and the
 * Angular-level options allow it. Option `enabled` takes precedence over the
 * global override, and both default to `true`. Returns a new object with a
 * resolved boolean `enabled` field.
 * @param {DecafSentryAngularOptions | null} [options] - Per-call or per-instance options.
 * @returns {DecafSentryAngularOptions & { enabled: boolean }} Effective options with resolved `enabled`.
 * @function resolveDecafSentryAngularOptions
 */
export function resolveDecafSentryAngularOptions(
  options?: DecafSentryAngularOptions | null
): DecafSentryAngularOptions & { enabled: boolean } {
  const coreEnabled = getSentryOptions().enabled !== false;
  const angularEnabled = options
    ? options.enabled !== false
    : globalEnabled !== false;
  const enabled = coreEnabled && angularEnabled;
  return { ...(options ?? {}), enabled };
}

/**
 * @description Reports whether the Angular Sentry bridge is enabled.
 * @summary Convenience wrapper around {@link resolveDecafSentryAngularOptions}.
 * @param {DecafSentryAngularOptions | null} [options] - Per-call or per-instance options.
 * @returns {boolean} `true` when both core and Angular Sentry are enabled.
 * @function isDecafSentryAngularEnabled
 */
export function isDecafSentryAngularEnabled(
  options?: DecafSentryAngularOptions | null
): boolean {
  return resolveDecafSentryAngularOptions(options).enabled;
}
