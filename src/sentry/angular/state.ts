import { resetDecafSentryAngularOptions } from "./options";
import { resetSentryAngularRouteRegistry } from "./route-metadata";
import { resetSentryAngularRuntime } from "./runtime";
import { resetSentryAngularTraceState } from "./trace";

/**
 * @description Resets all mutable Angular Sentry bridge state.
 * @summary Clears global options, the injected/loaded runtime and pending
 * operations, the route class registry, and the per-injector trace cache.
 * Intended for tests and teardown.
 * @returns {void}
 * @function resetDecafSentryAngularState
 */
export function resetDecafSentryAngularState(): void {
  resetDecafSentryAngularOptions();
  resetSentryAngularRuntime();
  resetSentryAngularRouteRegistry();
  resetSentryAngularTraceState();
}
