import { Model } from "@decaf-ts/decorator-validation";
import { SentryAttributes, SentryIntegrationId } from "./constants";
import { extractNamedContextAttributes } from "./context";
import { resolveSentryOptions, sanitizerOptionsOf } from "./options";
import { addSentryBreadcrumb, runWithSentryRuntime } from "./runtime";
import { sanitizeSentryString, sanitizeSentryValue } from "./sanitizer";
import type {
  SentryPersistenceObserverOptions,
  SentrySanitizerOptions,
} from "./types";

/**
 * @description Structural subset of `Repository`/`ModelService` observe seams.
 * @summary Matches the existing `observe(observer, filter)` contract on core
 * repositories and model services so the Sentry observer needs no new core
 * hooks.
 * @interface SentryObservableLike
 */
export interface SentryObservableLike {
  /**
   * @description Registers an observer on the repository/service.
   * @param {{refresh: Function}} observer - Observer with an async `refresh`.
   * @param {Function} [filter] - Optional event filter predicate.
   * @returns {Function} Unsubscribe function.
   */
  observe(
    observer: { refresh(...args: any[]): Promise<void> },
    filter?: (...args: any[]) => boolean
  ): () => void;
}

/**
 * @description Filter predicate signature accepted by the observer seam.
 * @summary Receives `(table, event, id, ...args)` and returns whether the
 * event should notify the observer.
 * @callback SentryObserverFilter
 * @param {unknown} table - Model/table identifier.
 * @param {unknown} event - Operation/event name.
 * @param {unknown} id - Entity id (or composite id array).
 * @param {...any} args - Remaining observer arguments (may include a context).
 * @returns {boolean} `true` to observe the event.
 */
export interface SentryObserverFilter {
  (
    table: unknown,
    event: unknown,
    id: unknown,
    ...args: any[]
  ): boolean;
}

/**
 * @description Resolves a safe model/table name for a breadcrumb.
 * @summary Prefers a non-empty string, then `Model.tableName(model)`, then a
 * function/constructor name, falling back to `"unknown"`.
 * @param {unknown} model - Model class, table name, or string.
 * @returns {string} Safe table name.
 */
function tableNameOf(model: unknown): string {
  if (typeof model === "string" && model.length) return model;
  if (!model) return "unknown";
  try {
    const tableName = (Model as unknown as {
      tableName?: (candidate: unknown) => unknown;
    }).tableName;
    if (typeof tableName === "function") {
      const name = tableName(model);
      if (typeof name === "string" && name.length) return name;
    }
  } catch {
    return functionNameOf(model);
  }
  return functionNameOf(model);
}

/**
 * @description Safely resolves a function/constructor name.
 * @param {unknown} value - Function or instance.
 * @returns {string} Name or `"unknown"`.
 */
function functionNameOf(value: unknown): string {
  try {
    if (typeof value === "function") {
      const name = (value as { name?: string }).name;
      if (typeof name === "string" && name.length) return name;
    }
    if (value && typeof value === "object") {
      const name = (value as { constructor?: { name?: string } }).constructor
        ?.name;
      if (typeof name === "string" && name.length) return name;
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

/**
 * @description Normalizes an observed entity id for breadcrumb data.
 * @summary Maps composite id arrays entry-by-entry to primitives or strings;
 * keeps string/number/boolean ids; stringifies other non-null values; returns
 * `undefined` for `null`/`undefined`.
 * @param {unknown} id - Observed entity id.
 * @returns {unknown} Normalized id.
 */
function idValueOf(id: unknown): unknown {
  if (Array.isArray(id)) {
    return id.map((entry) => {
      if (
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean"
      ) {
        return entry;
      }
      return String(entry);
    });
  }
  if (
    typeof id === "string" ||
    typeof id === "number" ||
    typeof id === "boolean"
  ) {
    return id;
  }
  return id === undefined || id === null ? undefined : String(id);
}

/**
 * @description Finds the last context-like observer argument.
 * @summary Returns the last object exposing a callable `getOrUndefined` or
 * `get` method.
 * @param {unknown[]} args - Observer arguments.
 * @returns {unknown} The context-like argument or `undefined`.
 */
function lastContext(args: unknown[]): unknown {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const candidate = args[index];
    if (
      candidate &&
      typeof candidate === "object" &&
      (typeof (candidate as { getOrUndefined?: unknown }).getOrUndefined ===
        "function" ||
        typeof (candidate as { get?: unknown }).get === "function")
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * @description Optional persistence observer that adds post-write Sentry breadcrumbs.
 * @summary Registers through the existing `Repository.observe`/
 * `ModelService.observe` seam with the id `"decaf-sentry"`. On each observed
 * post-write event it adds an info breadcrumb (`category` default `"crud"`,
 * message `<operation> <table>`, data containing `decaf.model`,
 * `decaf.operation`, `decaf.id`, and only named context attributes). It never
 * starts spans, captures exceptions, or reads raw context/JWT values, and
 * respects `enabled === false` and `breadcrumbs === false`. Non-transactional
 * CRUD durations are not instrumented.
 * @class SentryPersistenceObserver
 * @example
 * ```ts
 * import { Repository } from "@decaf-ts/core";
 * import { registerSentryPersistenceObserver } from "@decaf-ts/integrations/sentry";
 *
 * const stop = registerSentryPersistenceObserver(Repository.forModel(Invoice));
 * // later: stop() to unsubscribe
 * ```
 */
export class SentryPersistenceObserver {
  /** Stable observer id (`"decaf-sentry"`). */
  readonly id: string;
  /** Per-instance observer and Sentry options. */
  protected readonly options?: SentryPersistenceObserverOptions;

  /**
   * @description Creates a Sentry persistence observer.
   * @param {SentryPersistenceObserverOptions} [options] - Observer options.
   */
  constructor(options?: SentryPersistenceObserverOptions) {
    this.id = SentryIntegrationId;
    this.options = options;
  }

  /**
   * @description Handles one observed persistence event.
   * @summary No-op when resolved `enabled === false` or `breadcrumbs === false`.
   * Builds a sanitized `crud` breadcrumb from the model/table name, event
   * operation, normalized id, and named context attributes, then queues/adds it
   * through the Sentry runtime shim. Never throws and never captures.
   * @param {unknown} model - Model/table identifier.
   * @param {unknown} event - Operation/event name.
   * @param {unknown} id - Entity id or composite id array.
   * @param {...unknown} args - Extra arguments; the last context-like value is read for named keys.
   * @returns {Promise<void>} Resolves after the breadcrumb is queued/added.
   */
  async refresh(model: unknown, event: unknown, id: unknown, ...args: unknown[]): Promise<void> {
    const options = resolveSentryOptions(this.options);
    if (options.enabled === false) return;
    if (options.breadcrumbs === false) return;
    try {
      const sanitizer: SentrySanitizerOptions = sanitizerOptionsOf(options);
      const table = sanitizeSentryString(tableNameOf(model), sanitizer);
      const operation = sanitizeSentryString(
        String(event ?? "").split("?")[0].split("#")[0],
        sanitizer
      );
      const entityId = sanitizeSentryValue(idValueOf(id), sanitizer);
      const contextAttributes = extractNamedContextAttributes(
        lastContext(args),
        sanitizer
      );
      const data: Record<string, unknown> = {
        ...contextAttributes,
        [SentryAttributes.model]: table,
        [SentryAttributes.operation]: operation,
        [SentryAttributes.id]: entityId,
      };
      Object.keys(data).forEach((key) => {
        if (data[key] === undefined) delete data[key];
      });
      const breadcrumb = {
        category: this.options?.category || "crud",
        level: "info",
        message: `${operation} ${table}`,
        data,
      };
      runWithSentryRuntime(
        (runtime) => addSentryBreadcrumb(runtime, breadcrumb),
        options.runtime
      );
    } catch {
      return;
    }
  }

  /**
   * @description Registers this observer on a repository or model service.
   * @param {SentryObservableLike} repository - Target exposing `observe`.
   * @param {SentryObserverFilter} [filter] - Optional event filter.
   * @returns {Function} Unsubscribe function returned by `observe`.
   */
  observe(repository: SentryObservableLike, filter?: SentryObserverFilter): () => void {
    return repository.observe(this, filter as any);
  }

  /**
   * @description Alias of {@link SentryPersistenceObserver.observe}.
   * @param {SentryObservableLike} repository - Target exposing `observe`.
   * @param {SentryObserverFilter} [filter] - Optional event filter.
   * @returns {Function} Unsubscribe function.
   */
  register(repository: SentryObservableLike, filter?: SentryObserverFilter): () => void {
    return this.observe(repository, filter);
  }

  /**
   * @description Returns the stable observer id.
   * @returns {string} `"decaf-sentry"`.
   */
  toString(): string {
    return this.id;
  }
}

/**
 * @description Registers a persistence observer on a repository or model service.
 * @summary Convenience wrapper creating a default {@link SentryPersistenceObserver}
 * when none is supplied and delegating to `observer.observe(target, filter)`.
 * @param {SentryObservableLike} target - `Repository` or `ModelService`.
 * @param {SentryPersistenceObserver} [observer] - Observer instance to register.
 * @param {SentryObserverFilter} [filter] - Optional event filter.
 * @returns {Function} Unsubscribe function.
 * @function registerSentryPersistenceObserver
 */
export function registerSentryPersistenceObserver(
  target: SentryObservableLike,
  observer: SentryPersistenceObserver = new SentryPersistenceObserver(),
  filter?: SentryObserverFilter
): () => void {
  return observer.observe(target, filter);
}

/**
 * @description Creates a configured {@link SentryPersistenceObserver}.
 * @param {SentryPersistenceObserverOptions} [options] - Observer options.
 * @returns {SentryPersistenceObserver} New observer instance.
 * @function createSentryPersistenceObserver
 */
export function createSentryPersistenceObserver(
  options?: SentryPersistenceObserverOptions
): SentryPersistenceObserver {
  return new SentryPersistenceObserver(options);
}
