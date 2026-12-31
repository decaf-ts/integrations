import { SentryAngularSpecifiers } from "./constants";
import type { SentryAngularRuntimeLike } from "./types";

type AngularRuntimeHandler = (runtime: SentryAngularRuntimeLike) => void;

const MAX_PENDING_OPERATIONS = 100;
const LOAD_RETRY_INTERVAL_MS = 1000;

let injectedRuntime: SentryAngularRuntimeLike | undefined;
let loadedRuntime: SentryAngularRuntimeLike | undefined;
let loadPromise: Promise<SentryAngularRuntimeLike | undefined> | undefined;
let loadFailureAt: number | undefined;
let pendingOperations: AngularRuntimeHandler[] = [];

function flattenModule(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  const fallback = source["default"];
  if (fallback && typeof fallback === "object") {
    for (const key of Object.keys(fallback as Record<string, unknown>)) {
      try {
        target[key] = (fallback as Record<string, unknown>)[key];
      } catch {
        continue;
      }
    }
  }
  for (const key of Object.keys(source)) {
    if (key === "default") continue;
    try {
      target[key] = source[key];
    } catch {
      continue;
    }
  }
  return Object.keys(target).length ? target : undefined;
}

function importOptional(specifier: string): Promise<unknown> {
  return import(/* webpackIgnore: true */ specifier).catch(() => undefined);
}

function clearPending(): void {
  pendingOperations = [];
}

function flushPending(runtime: SentryAngularRuntimeLike): void {
  const operations = pendingOperations;
  clearPending();
  for (const operation of operations) {
    try {
      operation(runtime);
    } catch {
      continue;
    }
  }
}

/**
 * @description Returns the currently available Angular Sentry runtime.
 * @summary Prefers an explicitly injected runtime over a lazily loaded one.
 * @returns {SentryAngularRuntimeLike | undefined} The active runtime, if any.
 * @function getSentryAngularRuntime
 */
export function getSentryAngularRuntime():
  | SentryAngularRuntimeLike
  | undefined {
  return injectedRuntime ?? loadedRuntime;
}

/**
 * @description Injects an explicit Angular Sentry runtime and replays queued operations.
 * @summary Passing `null`/`undefined` clears the injected runtime. When a runtime
 * is set, operations queued while no runtime was available are flushed in order
 * and cleared.
 * @param {SentryAngularRuntimeLike | null} [runtime] - Runtime to inject, or nullish to clear.
 * @returns {void}
 * @function setSentryAngularRuntime
 */
export function setSentryAngularRuntime(
  runtime?: SentryAngularRuntimeLike | null
): void {
  injectedRuntime = runtime ?? undefined;
  if (injectedRuntime) flushPending(injectedRuntime);
}

/**
 * @description Resets the Angular Sentry runtime shim state.
 * @summary Clears the injected runtime, cached loaded runtime, in-flight load
 * promise, failure timestamp, and pending operation queue.
 * @returns {void}
 * @function resetSentryAngularRuntime
 */
export function resetSentryAngularRuntime(): void {
  injectedRuntime = undefined;
  loadedRuntime = undefined;
  loadPromise = undefined;
  loadFailureAt = undefined;
  pendingOperations = [];
}

/**
 * @description Lazily loads the optional Angular Sentry peers.
 * @summary Returns the injected runtime when present, a cached loaded runtime,
 * or an in-flight load promise. Dynamically imports `@sentry/angular` and
 * `@sentry/browser` with `webpackIgnore`, merges their namespaces (Angular
 * wins), caches the result, replays queued operations, and degrades to
 * `undefined` when neither peer loads. Failed loads are not retried for one
 * second.
 * @returns {Promise<SentryAngularRuntimeLike | undefined>} The loaded runtime or `undefined`.
 * @function loadSentryAngularRuntime
 */
export function loadSentryAngularRuntime(): Promise<
  SentryAngularRuntimeLike | undefined
> {
  if (injectedRuntime) return Promise.resolve(injectedRuntime);
  if (loadedRuntime) return Promise.resolve(loadedRuntime);
  if (loadPromise) return loadPromise;
  if (
    loadFailureAt !== undefined &&
    Date.now() - loadFailureAt < LOAD_RETRY_INTERVAL_MS
  ) {
    return Promise.resolve(undefined);
  }
  loadPromise = (async () => {
    const [angularModule, browserModule] = await Promise.all([
      importOptional(SentryAngularSpecifiers.angular),
      importOptional(SentryAngularSpecifiers.browser),
    ]);
    const angular = flattenModule(angularModule);
    const browser = flattenModule(browserModule);
    if (!angular && !browser) {
      loadFailureAt = Date.now();
      loadPromise = undefined;
      clearPending();
      return undefined;
    }
    const runtime = {
      ...(browser || {}),
      ...(angular || {}),
    } as SentryAngularRuntimeLike;
    loadedRuntime = runtime;
    loadFailureAt = undefined;
    flushPending(runtime);
    return runtime;
  })().catch(() => {
    loadFailureAt = Date.now();
    loadPromise = undefined;
    clearPending();
    return undefined;
  });
  return loadPromise;
}

/**
 * @description Runs a callback with the Angular Sentry runtime, queueing when unavailable.
 * @summary Invokes `handler` immediately with the current runtime (or
 * `explicitRuntime`), swallowing callback errors. When no runtime is available,
 * the handler is queued (bounded to the latest 100 operations) and a lazy load
 * is triggered; queued handlers run once a runtime becomes available.
 * @param {(runtime: SentryAngularRuntimeLike) => void} handler - Operation to run with the runtime.
 * @param {SentryAngularRuntimeLike} [explicitRuntime] - Runtime to prefer when none is injected.
 * @returns {void}
 * @function runWithSentryAngularRuntime
 */
export function runWithSentryAngularRuntime(
  handler: AngularRuntimeHandler,
  explicitRuntime?: SentryAngularRuntimeLike
): void {
  const runtime = getSentryAngularRuntime() ?? explicitRuntime;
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
  void loadSentryAngularRuntime();
}
