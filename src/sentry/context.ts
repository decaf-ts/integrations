import { SentryAttributes } from "./constants";
import { sanitizeSentryString } from "./sanitizer";
import type { SentryContextLike, SentrySanitizerOptions } from "./types";

/** Maximum number of scalar entries copied from a context list value. */
const MAX_LIST_ITEMS = 50;

/**
 * @description Converts a named context value into a safe scalar attribute.
 * @summary Strings are sanitized; finite numbers, booleans, and bigint strings
 * are preserved/stringified. For objects, the first readable scalar among
 * `id`, `sub`, `username`, `name`, `code`, and `key` is returned. Never copies
 * arbitrary object/array payloads.
 * @param {unknown} value - Raw context value.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer options.
 * @returns {(string|number|boolean|undefined)} A safe scalar, or `undefined`
 * when the value cannot be reduced.
 * @function safeContextScalar
 */
export function safeContextScalar(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): string | number | boolean | undefined {
  return safeContextScalarAt(value, sanitizer, 0);
}

const MAX_SCALAR_DEPTH = 4;

function safeContextScalarAt(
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
    for (const field of ["id", "sub", "username", "name", "code", "key"]) {
      try {
        const scalar = safeContextScalarAt(
          candidate[field],
          sanitizer,
          depth + 1
        );
        if (scalar !== undefined) return scalar;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * @description Converts an array context value into a bounded scalar list.
 * @summary Copies at most {@link MAX_LIST_ITEMS} scalar entries (dropping
 * unreadable ones) and returns `undefined` for an empty list. Non-array values
 * are reduced with {@link safeContextScalar}.
 * @param {unknown} value - Raw context value.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer options.
 * @returns {(Array<string|number|boolean>|string|number|boolean|undefined)} The
 * safe list/scalar or `undefined`.
 */
function safeContextList(
  value: unknown,
  sanitizer: SentrySanitizerOptions
): Array<string | number | boolean> | string | number | boolean | undefined {
  if (Array.isArray(value)) {
    const items: Array<string | number | boolean> = [];
    for (let index = 0; index < value.length && items.length < MAX_LIST_ITEMS; index += 1) {
      const item = safeContextScalar(value[index], sanitizer);
      if (item !== undefined) items.push(item);
    }
    return items.length ? items : undefined;
  }
  return safeContextScalar(value, sanitizer);
}

/**
 * @description Reads one named key from a Decaf context-like object.
 * @summary Prefers `getOrUndefined`, falls back to `get`, and swallows any
 * thrown accessor error, returning `undefined`.
 * @param {unknown} context - Context-like object.
 * @param {string} key - Named key to read.
 * @returns {unknown} The raw named value or `undefined`.
 */
function readContext(context: unknown, key: string): unknown {
  if (!context || typeof context !== "object") return undefined;
  const candidate = context as SentryContextLike;
  try {
    if (typeof candidate.getOrUndefined === "function") {
      return candidate.getOrUndefined(key);
    }
    if (typeof candidate.get === "function") return candidate.get(key);
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @description Extracts only explicitly named Decaf context attributes.
 * @summary Reads `user`, `organization` (falling back to `tenant`), `roles`,
 * `namespaces`, `verified`, `operation`, and `correlationId` through the
 * context getters and maps them to `decaf.*` attributes. No raw context object,
 * header, token, or JWT is copied. Organization also populates `decaf.tenant`.
 * @param {unknown} context - Context-like object (or `undefined`).
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer options.
 * @returns {Record<string, unknown>} Map of extracted `decaf.*` attributes.
 * @function extractNamedContextAttributes
 */
export function extractNamedContextAttributes(
  context: unknown,
  sanitizer: SentrySanitizerOptions
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  if (!context) return attributes;
  const user = safeContextScalar(readContext(context, "user"), sanitizer);
  if (user !== undefined) attributes[SentryAttributes.user] = user;
  const organization = safeContextScalar(
    readContext(context, "organization") ?? readContext(context, "tenant"),
    sanitizer
  );
  if (organization !== undefined) {
    attributes[SentryAttributes.organization] = organization;
    attributes[SentryAttributes.tenant] = organization;
  }
  const roles = safeContextList(readContext(context, "roles"), sanitizer);
  if (roles !== undefined) attributes[SentryAttributes.roles] = roles;
  const namespaces = safeContextList(
    readContext(context, "namespaces"),
    sanitizer
  );
  if (namespaces !== undefined) {
    attributes[SentryAttributes.namespaces] = namespaces;
  }
  const verified = readContext(context, "verified");
  if (typeof verified === "boolean") {
    attributes[SentryAttributes.verified] = verified;
  }
  const rawOperation = readContext(context, "operation");
  const operationSource =
    typeof rawOperation === "string"
      ? rawOperation.split("?")[0].split("#")[0]
      : rawOperation;
  let operation = safeContextScalar(operationSource, sanitizer);
  if (typeof operation === "string") {
    operation = sanitizeSentryString(
      operation.split("?")[0].split("#")[0],
      sanitizer
    );
  }
  if (operation !== undefined) {
    attributes[SentryAttributes.operation] = operation;
  }
  const correlationId = safeContextScalar(
    readContext(context, "correlationId"),
    sanitizer
  );
  if (correlationId !== undefined) {
    attributes[SentryAttributes.correlationId] = correlationId;
  }
  return attributes;
}
