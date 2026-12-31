import { Decoration, Metadata } from "@decaf-ts/decoration";
import { TransactionalKeys } from "@decaf-ts/transactional-decorators";
import {
  SentryAttributes,
  SentryDefaultRedactionReplacement,
  SentrySpanStatusError,
  SentrySpanStatusOk,
} from "./constants";
import { configureSentry, resolveSentryOptions } from "./options";
import {
  captureSentryException,
  endSentrySpan,
  getSentryRuntime,
  setSentrySpanAttributes,
  setSentrySpanStatus,
  setSentryRuntime,
  startSentrySpan,
} from "./runtime";
import { sanitizeSentryString } from "./sanitizer";
import type {
  SentryContextLike,
  SentryExtensionOptions,
  SentryOptions,
  SentryRuntimeLike,
  SentrySanitizerOptions,
} from "./types";

/** Metadata marker preventing the transactional extension from wrapping a method twice. */
const EXTENSION_MARKER = "sentry.transactional";
/** Sentry span operation name for transactional methods. */
const SPAN_OP = "db.transaction";

/** Whether the Decoration extension has been registered in this process. */
let extensionsInstalled = false;
/** Install-time options merged with the Sentry extension options. */
let extensionOptions: SentryExtensionOptions = {};

/**
 * @description Resolves sanitizer options for transactional spans.
 * @summary Uses `sanitizer.replacement`, then `options.replacement`, then
 * `"[REDACTED]"`, while keeping other sanitizer fields.
 * @param {SentryOptions} [options] - Effective Sentry options.
 * @returns {SentrySanitizerOptions} Sanitizer options with a replacement.
 */
function sanitizerOptionsOf(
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

/**
 * @description Structural check for a Decaf context argument.
 * @summary Requires object values with callable `get` and `getOrUndefined` plus
 * either `accumulate` or a defined `cache`.
 * @param {unknown} value - Candidate argument.
 * @returns {boolean} `true` when value looks like a Decaf context.
 */
function isContextLike(value: unknown): value is SentryContextLike {
  if (!value || typeof value !== "object") return false;
  try {
    const candidate = value as SentryContextLike;
    return (
      typeof candidate.get === "function" &&
      typeof candidate.getOrUndefined === "function" &&
      (typeof candidate.accumulate === "function" ||
        candidate.cache !== undefined)
    );
  } catch {
    return false;
  }
}

/**
 * @description Finds the last context-like argument in a call.
 * @param {unknown[]} args - Method call arguments.
 * @returns {SentryContextLike | undefined} The context argument, if found.
 */
function findContext(args: unknown[]): SentryContextLike | undefined {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (isContextLike(args[index])) return args[index] as SentryContextLike;
  }
  return undefined;
}

/**
 * @description Reduces a context value to a safe span attribute scalar.
 * @summary Mirrors the context/mapper identity reduction: sanitized strings,
 * finite numbers, booleans, bigint strings, or the first scalar among `id`,
 * `sub`, `username`, `name`, and `code` on objects.
 * @param {unknown} value - Raw value.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @returns {(string|number|boolean|undefined)} Safe scalar or `undefined`.
 */
const MAX_SCALAR_DEPTH = 4;

function safeScalar(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): string | number | boolean | undefined {
  return safeScalarAt(value, sanitizer, 0);
}

function safeScalarAt(
  value: unknown,
  sanitizer: SentrySanitizerOptions,
  depth: number
): string | number | boolean | undefined {
  if (typeof value === "string") return sanitizeSentryString(value, sanitizer);
  if (typeof value === "number")
    return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value && typeof value === "object") {
    if (depth >= MAX_SCALAR_DEPTH) return undefined;
    const candidate = value as Record<string, unknown>;
    for (const field of ["id", "sub", "username", "name", "code"]) {
      try {
        const scalar = safeScalarAt(candidate[field], sanitizer, depth + 1);
        if (scalar !== undefined) return scalar;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * @description Reads a named value from a Decaf context, swallowing errors.
 * @summary Prefers `getOrUndefined`, then `get`.
 * @param {SentryContextLike | undefined} context - Source context.
 * @param {string} key - Named key.
 * @returns {unknown} Raw value or `undefined`.
 */
function readContextValue(
  context: SentryContextLike | undefined,
  key: string
): unknown {
  if (!context) return undefined;
  try {
    if (typeof context.getOrUndefined === "function") {
      return context.getOrUndefined(key);
    }
    if (typeof context.get === "function") return context.get(key);
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @description Returns a safe type/constructor name for a value.
 * @summary Uses the constructor name for objects, otherwise `typeof value`;
 * returns `"unknown"` when inspection throws.
 * @param {unknown} value - Value to inspect.
 * @returns {string | undefined} Type name or `undefined` for falsy values.
 */
function safeTypeName(value: unknown): string | undefined {
  if (!value) return undefined;
  try {
    if (typeof value === "object") {
      const name = (value as { constructor?: { name?: string } }).constructor
        ?.name;
      if (typeof name === "string" && name.length) return name;
    }
    return typeof value;
  } catch {
    return "unknown";
  }
}

/**
 * @description Resolves the owner object/class name for a transactional method.
 * @summary Uses a function's `.name` or an instance's constructor name.
 * @param {unknown} value - Function or instance.
 * @returns {string | undefined} Name or `undefined`.
 */
function objectNameOf(value: unknown): string | undefined {
  if (!value) return undefined;
  try {
    if (typeof value === "function") {
      const name = (value as { name?: string }).name;
      if (typeof name === "string" && name.length) return name;
    }
    const ctorName = (value as { constructor?: { name?: string } }).constructor
      ?.name;
    if (typeof ctorName === "string" && ctorName.length) return ctorName;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @description Infers a model/table name from a transaction owner.
 * @summary Inspects `class`, `model`, `repo`, and `repository` properties
 * (and nested `class`/`model` fields) and returns a function or constructor
 * name when available.
 * @param {unknown} value - Transaction owner (`this`).
 * @returns {string | undefined} Model name or `undefined`.
 */
function modelNameOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  for (const key of ["class", "model", "repo", "repository"]) {
    try {
      const nested = candidate[key];
      if (!nested) continue;
      if (typeof nested === "function") {
        const name = objectNameOf(nested);
        if (name) return name;
      } else if (typeof nested === "object") {
        const nestedRecord = nested as Record<string, unknown>;
        for (const modelKey of ["class", "model"]) {
          const model = nestedRecord[modelKey];
          if (typeof model === "function") {
            const name = objectNameOf(model);
            if (name) return name;
          }
        }
        const nestedName = objectNameOf(nested);
        if (nestedName) return nestedName;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * @description Builds sanitized span attributes for a transactional call.
 * @summary Adds `decaf.method`, optional `decaf.object` and `decaf.model`, and
 * — when a Decaf context argument is present — named `decaf.correlation_id`,
 * `decaf.user`, `decaf.organization`/`decaf.tenant`, `decaf.operation`, and
 * `decaf.transaction_lock` (the lock's constructor/type name). Arguments other
 * than the context are never captured.
 * @param {unknown} thisArg - Method receiver.
 * @param {string} methodName - Wrapped method name.
 * @param {unknown[]} args - Call arguments (searched for a context).
 * @param {SentryOptions} options - Effective Sentry options.
 * @returns {Record<string, unknown>} Sanitized span attributes.
 */
function buildTransactionalAttributes(
  thisArg: unknown,
  methodName: string,
  args: unknown[],
  options: SentryOptions
): Record<string, unknown> {
  const sanitizer = sanitizerOptionsOf(options);
  const attributes: Record<string, unknown> = {
    [SentryAttributes.method]: sanitizeSentryString(methodName, sanitizer),
  };
  const objectName = objectNameOf(thisArg);
  if (objectName) {
    attributes[SentryAttributes.object] = sanitizeSentryString(
      objectName,
      sanitizer
    );
  }
  const modelName = modelNameOf(thisArg);
  if (modelName) {
    attributes[SentryAttributes.model] = sanitizeSentryString(
      modelName,
      sanitizer
    );
  }
  const context = findContext(args);
  if (context) {
    const correlation = safeScalar(
      readContextValue(context, "correlationId"),
      sanitizer
    );
    if (correlation !== undefined) {
      attributes[SentryAttributes.correlationId] = correlation;
    }
    const user = safeScalar(readContextValue(context, "user"), sanitizer);
    if (user !== undefined) attributes[SentryAttributes.user] = user;
    const organization = safeScalar(
      readContextValue(context, "organization") ??
        readContextValue(context, "tenant"),
      sanitizer
    );
    if (organization !== undefined) {
      attributes[SentryAttributes.organization] = organization;
      attributes[SentryAttributes.tenant] = organization;
    }
    const rawOperation = readContextValue(context, "operation");
    const operationSource =
      typeof rawOperation === "string"
        ? rawOperation.split("?")[0].split("#")[0]
        : rawOperation;
    let operation = safeScalar(operationSource, sanitizer);
    if (typeof operation === "string") {
      operation = sanitizeSentryString(
        operation.split("?")[0].split("#")[0],
        sanitizer
      );
    }
    if (operation !== undefined) {
      attributes[SentryAttributes.operation] = operation;
    }
    const lock = readContextValue(context, "transactionLock");
    const lockType = safeTypeName(lock);
    if (lockType) {
      attributes[SentryAttributes.transactionLock] = sanitizeSentryString(
        lockType,
        sanitizer
      );
    }
  }
  return attributes;
}

/**
 * @description Builds string/number/boolean tags from transactional attributes.
 * @summary Keeps primitive `decaf.*` attributes; used on optional exception
 * capture context.
 * @param {Record<string, unknown>} attributes - Span attributes.
 * @returns {Record<string, any>} Tag map.
 */
function buildTransactionalTags(
  attributes: Record<string, unknown>
): Record<string, any> {
  const tags: Record<string, any> = {};
  Object.entries(attributes).forEach(([key, value]) => {
    if (!key.startsWith("decaf.")) return;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      tags[key] = value;
    }
  });
  return tags;
}

/**
 * @description Finalizes a transactional span with outcome and status.
 * @summary Sets `decaf.transaction.outcome` to `commit` or `error`; sets span
 * status to `{ code: 1 }` on success or `{ code: 2, message }` with a
 * sanitized error message on failure. When `captureExceptions === true` in
 * extension options, an error outcome also captures the thrown error with
 * sanitized tags/extra/contexts/attributes; the captured transactional
 * exception is sanitized at egress via `sanitizeSentryException` using the
 * resolved sanitizer options (it is never forwarded raw). Always ends the
 * span.
 * @param {ReturnType<typeof startSentrySpan>} span - Span to finish (no-op when absent).
 * @param {SentryRuntimeLike} runtime - Target Sentry runtime.
 * @param {Record<string, unknown>} attributes - Span attributes.
 * @param {SentryExtensionOptions} options - Extension options.
 * @param {boolean} ok - Whether the method succeeded.
 * @param {unknown} [error] - Thrown/rejected error on failure.
 * @param {SentrySanitizerOptions} [sanitizer] - Effective sanitizer options applied to span status and exception egress.
 * @returns {void}
 */
function finishSpan(
  span: ReturnType<typeof startSentrySpan>,
  runtime: SentryRuntimeLike,
  attributes: Record<string, unknown>,
  options: SentryExtensionOptions,
  ok: boolean,
  error?: unknown,
  sanitizer?: SentrySanitizerOptions
): void {
  if (!span) return;
  setSentrySpanAttributes(span, {
    [SentryAttributes.transactionOutcome]: ok ? "commit" : "error",
  });
  if (ok) {
    setSentrySpanStatus(span, { code: SentrySpanStatusOk });
  } else {
    const message =
      error instanceof Error
        ? sanitizeSentryString(error.message, sanitizer)
        : sanitizeSentryString(String(error), sanitizer);
    setSentrySpanStatus(span, {
      code: SentrySpanStatusError,
      message,
    });
    if (options.captureExceptions === true) {
      const tags = buildTransactionalTags(attributes);
      captureSentryException(
        runtime,
        error,
        {
          level: "error",
          tags,
          extra: { ...attributes },
          contexts: { decaf: { ...attributes } },
          attributes: { ...attributes },
        },
        sanitizer
      );
    }
  }
  endSentrySpan(span);
}

/**
 * @description Creates the Decoration extension decorator for `@transactional`.
 * @summary Wraps a transactional method once per owner/property (guarded by a
 * metadata marker) after the base decorator ran. At call time it resolves the
 * extension options and an injected/explicit runtime; when disabled or no
 * runtime exists, the original method runs untouched. Otherwise it starts a
 * `db.transaction` span named `<objectName>.<methodName>` (default object name
 * `decaf`), attaches sanitized attributes, and finishes the span on sync return,
 * async resolution, or thrown/rejected error (re-throwing the original error).
 * @returns {Function} A method decorator.
 */
function transactionalExtensionDecorator() {
  return function (
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ): PropertyDescriptor | undefined {
    if (
      propertyKey === undefined ||
      !descriptor ||
      typeof descriptor.value !== "function"
    ) {
      return descriptor;
    }
    const owner =
      typeof target === "function" ? target : target?.constructor ?? target;
    const marker = Metadata.key(EXTENSION_MARKER, propertyKey.toString());
    try {
      if (Metadata.get(owner, marker)) return descriptor;
      Metadata.set(owner, marker, true);
    } catch {
      return descriptor;
    }
    const original = descriptor.value;
    const methodName = propertyKey.toString();
    descriptor.value = function (this: unknown, ...callArgs: unknown[]) {
      const options = resolveSentryOptions(
        extensionOptions
      ) as SentryExtensionOptions;
      if (options.enabled === false) return original.apply(this, callArgs);
      const runtime = getSentryRuntime() ?? options.runtime;
      if (!runtime) return original.apply(this, callArgs);
      const sanitizer = sanitizerOptionsOf(options);
      let attributes: Record<string, unknown>;
      try {
        attributes = buildTransactionalAttributes(
          this,
          methodName,
          callArgs,
          options
        );
      } catch {
        attributes = {
          [SentryAttributes.method]: sanitizeSentryString(
            methodName,
            sanitizer
          ),
        };
      }
      const objectName =
        (attributes[SentryAttributes.object] as string) || "decaf";
      let span: ReturnType<typeof startSentrySpan>;
      try {
        span = startSentrySpan(runtime, {
          name: `${objectName}.${methodName}`,
          op: SPAN_OP,
          attributes,
        });
      } catch {
        return original.apply(this, callArgs);
      }
      if (!span) return original.apply(this, callArgs);
      try {
        setSentrySpanAttributes(span, attributes);
      } catch {
        endSentrySpan(span);
        return original.apply(this, callArgs);
      }
      let result: unknown;
      try {
        result = original.apply(this, callArgs);
      } catch (error: unknown) {
        finishSpan(span, runtime, attributes, options, false, error, sanitizer);
        throw error;
      }
      if (
        result !== null &&
        result !== undefined &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        return Promise.resolve(result).then(
          (value) => {
            finishSpan(span, runtime, attributes, options, true, undefined, sanitizer);
            return value;
          },
          (error: unknown) => {
            finishSpan(span, runtime, attributes, options, false, error, sanitizer);
            throw error;
          }
        );
      }
      finishSpan(span, runtime, attributes, options, true, undefined, sanitizer);
      return result;
    };
    return descriptor;
  };
}

/**
 * @description Installs the Sentry `@transactional` Decoration extension.
 * @summary Registers a `Decoration.for(TransactionalKeys.TRANSACTIONAL).extend`
 * wrapper that adds a `db.transaction` Sentry span to transactional methods
 * without any core `@decaf-ts/core` change. Idempotent: the first call installs
 * the extension and returns `true`; later calls only merge options and return
 * `false`. When options are supplied they are merged into the extension's
 * options and the global Sentry configuration, and a provided runtime is
 * injected. Automatically invoked as a side effect when `./sentry` is imported;
 * it can also be called explicitly to pass options. Non-transactional CRUD
 * durations are intentionally not spanned (no new core/db-decorators hooks).
 * @param {SentryExtensionOptions} [options] - Extension and Sentry options.
 * @returns {boolean} `true` when this call performed the installation; `false`
 * when already installed.
 * @function installSentryExtensions
 * @example
 * ```ts
 * import { installSentryExtensions } from "@decaf-ts/integrations/sentry";
 *
 * const installed = installSentryExtensions({ captureExceptions: true });
 * ```
 */
export function installSentryExtensions(
  options?: SentryExtensionOptions
): boolean {
  if (options) {
    extensionOptions = { ...extensionOptions, ...options };
    configureSentry(options);
    if (options.runtime) setSentryRuntime(options.runtime);
  }
  if (extensionsInstalled) return false;
  extensionsInstalled = true;
  Decoration.for(TransactionalKeys.TRANSACTIONAL)
    .extend({
      decorator: transactionalExtensionDecorator,
    } as any)
    .apply();
  return true;
}

/**
 * @description Reports whether the transactional extension is installed.
 * @returns {boolean} `true` after {@link installSentryExtensions} succeeded.
 * @function isSentryExtensionsInstalled
 */
export function isSentryExtensionsInstalled(): boolean {
  return extensionsInstalled;
}
