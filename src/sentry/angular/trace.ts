import type { Injector } from "@angular/core";
import { resolveDecafSentryAngularOptions } from "./options";
import {
  getSentryAngularRuntime,
  loadSentryAngularRuntime,
} from "./runtime";
import type { DecafSentryAngularOptions } from "./types";

let traceStarts = new WeakMap<object, Promise<boolean>>();

/**
 * @description Clears the per-injector Angular Sentry trace-start cache.
 * @summary Used by {@link resetDecafSentryAngularState} and tests so a new
 * trace start can be attempted for the same injector.
 * @returns {void}
 * @function resetSentryAngularTraceState
 */
export function resetSentryAngularTraceState(): void {
  traceStarts = new WeakMap<object, Promise<boolean>>();
}

/**
 * @description Ensures the Angular Sentry trace service is started once per injector.
 * @summary Returns `false` immediately when disabled or the injector is invalid.
 * Otherwise resolves the explicit, injected, or lazily loaded Angular runtime,
 * checks for an existing `traceService`, or resolves/invokes the runtime's
 * `TraceService` through the injector. The resulting promise is memoized per
 * injector so concurrent calls share one attempt, and failures resolve to
 * `false` without throwing.
 * @param {Injector} injector - Angular injector used to resolve `TraceService`.
 * @param {DecafSentryAngularOptions} [options] - Angular Sentry options.
 * @returns {Promise<boolean>} Resolves `true` when a trace service is available.
 * @function startSentryAngularTrace
 */
export function startSentryAngularTrace(
  injector: Injector,
  options?: DecafSentryAngularOptions
): Promise<boolean> {
  const resolved = resolveDecafSentryAngularOptions(options);
  if (resolved.enabled === false) return Promise.resolve(false);
  if (!injector || typeof injector.get !== "function") {
    return Promise.resolve(false);
  }
  const key = injector as unknown as object;
  const existing = traceStarts.get(key);
  if (existing) return existing;
  const start = (async () => {
    try {
      const runtime =
        resolved.runtime ??
        getSentryAngularRuntime() ??
        (await loadSentryAngularRuntime());
      if (!runtime) return false;
      if (runtime.traceService !== undefined) return true;
      const TraceService = runtime.TraceService;
      if (typeof TraceService !== "function") return false;
      const instance = injector.get(TraceService as never, null);
      if (instance) return true;
      try {
        return !!new (TraceService as new (...args: any[]) => unknown)();
      } catch {
        return false;
      }
    } catch {
      return false;
    }
  })().catch(() => false);
  traceStarts.set(key, start);
  return start;
}
