import {
  CONTROL_RESULT_VIEWS,
  DEFAULT_CONTROL_LIMITS,
  type ControlResultView,
} from "./constants";
import { controlError } from "./errors";
import type {
  ControlProjectedResult,
  ControlResultProjectionOptions,
} from "./types";

const FORBIDDEN_FIELD_SEGMENTS = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function stringifyResult(value: unknown, fallback?: string): string | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? fallback : serialized;
  } catch (error) {
    throw controlError("VALIDATION", "result is not JSON-serializable", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * @description Computes the UTF-8 byte size of a result after JSON serialization.
 * @param {unknown} value Result value to measure.
 * @returns {number} Serialized byte length, or `0` when there is no JSON output.
 * @function serializeResultBytes
 * @memberOf module:integrations.control
 */
export function serializeResultBytes(value: unknown): number {
  if (value === undefined) return 0;
  const serialized = stringifyResult(value);
  if (serialized === undefined) return 0;
  return Buffer.byteLength(serialized, "utf8");
}

function pruneValue(value: unknown, seen: WeakSet<object>): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (
    typeof value === "undefined" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    return undefined;
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const output: unknown[] = [];
      for (const entry of value) {
        const next = pruneValue(entry, seen);
        if (next !== undefined) output.push(next);
      }
      return output;
    }
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_FIELD_SEGMENTS.has(key)) continue;
      const next = pruneValue(entry, seen);
      if (next !== undefined) setOwnProperty(output, key, next);
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function readField(source: unknown, field: string): { found: boolean; value?: unknown } {
  if (!isPlainObject(source)) return { found: false };
  if (Object.prototype.hasOwnProperty.call(source, field)) {
    return { found: true, value: source[field] };
  }
  if (!field.includes(".")) return { found: false };
  let current: unknown = source;
  for (const segment of field.split(".")) {
    if (
      !isPlainObject(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function writeField(target: Record<string, unknown>, field: string, value: unknown): void {
  if (!field.includes(".")) {
    setOwnProperty(target, field, value);
    return;
  }
  const segments = field.split(".");
  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (
      !Object.prototype.hasOwnProperty.call(current, segment) ||
      !isPlainObject(current[segment])
    ) {
      const next: Record<string, unknown> = {};
      setOwnProperty(current, segment, next);
      current = next;
    } else {
      current = current[segment] as Record<string, unknown>;
    }
  }
  setOwnProperty(current, segments[segments.length - 1], value);
}

function pickFields(value: unknown, fields: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => pickFields(entry, fields));
  }
  if (!isPlainObject(value)) return value;
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    const read = readField(value, field);
    if (read.found && read.value !== undefined) {
      writeField(output, field, read.value);
    }
  }
  return output;
}

function validateFields(fields: unknown): string[] | undefined {
  if (fields === undefined) return undefined;
  if (
    !Array.isArray(fields) ||
    fields.some((field) => typeof field !== "string" || field.trim().length === 0)
  ) {
    throw controlError(
      "VALIDATION",
      "result fields must be an array of non-empty strings"
    );
  }
  for (const field of fields as string[]) {
    const segments = field.split(".");
    if (segments.some((segment) => FORBIDDEN_FIELD_SEGMENTS.has(segment))) {
      throw controlError(
        "VALIDATION",
        "result fields must not reference reserved property names",
        { field }
      );
    }
  }
  return [...fields];
}

function resolveMaxBytes(options: ControlResultProjectionOptions): number {
  const maxBytes =
    options.maxResultBytes ??
    options.limits?.maxResultBytes ??
    DEFAULT_CONTROL_LIMITS.maxResultBytes;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw controlError("VALIDATION", "maxResultBytes must be a positive integer");
  }
  return maxBytes;
}

/**
 * @description Result of enforcing the maximum result byte limit.
 * @template T Result payload type.
 * @summary Contains the possibly truncated result, its serialized byte count,
 * and a truncation flag.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ResultLimitResult<T = unknown> {
  result: T;
  bytes: number;
  truncated: boolean;
}

function fitObjectItems<T extends Record<string, unknown>>(
  value: T,
  items: unknown[],
  limit: number
): ResultLimitResult<T> | undefined {
  let low = 0;
  let high = items.length;
  let best: { result: T; bytes: number } | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = {
      ...value,
      items: items.slice(0, mid),
      truncated: true,
    } as T;
    const bytes = serializeResultBytes(candidate);
    if (bytes <= limit) {
      best = { result: candidate, bytes };
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (!best) return undefined;
  return { result: best.result, bytes: best.bytes, truncated: true };
}

function fallbackTruncated(
  serialized: string,
  limit: number
): ResultLimitResult<unknown> {
  const minimal = { truncated: true };
  if (serializeResultBytes(minimal) <= limit) {
    let low = 0;
    let high = serialized.length;
    let best = "";
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const prefix = serialized.slice(0, mid);
      const candidate = { truncated: true, preview: prefix };
      if (serializeResultBytes(candidate) <= limit) {
        best = prefix;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best.length > 0) {
      const candidate = { truncated: true, preview: best };
      return {
        result: candidate,
        bytes: serializeResultBytes(candidate),
        truncated: true,
      };
    }
    return {
      result: minimal,
      bytes: serializeResultBytes(minimal),
      truncated: true,
    };
  }
  if (serializeResultBytes({}) <= limit) {
    return { result: {}, bytes: 2, truncated: true };
  }
  return { result: null, bytes: 4, truncated: true };
}

/**
 * @description Truncates a result to fit within the maximum result byte limit.
 * @summary Uses binary search to shrink object `items`, arrays, and strings, and
 * falls back to a truncated preview object or minimal markers when even an empty
 * value does not fit.
 *
 * @template T Result payload type.
 * @param {T} value Result value to limit.
 * @param {Pick<ControlResultProjectionOptions, "limits" | "maxResultBytes">} [options] Optional limit overrides.
 * @returns {ResultLimitResult<T>} Limited result with byte count and truncation flag.
 * @throws {ControlError} With code `VALIDATION` when the byte limit is invalid.
 * @function enforceResultLimit
 * @memberOf module:integrations.control
 */
export function enforceResultLimit<T>(
  value: T,
  options: Pick<ControlResultProjectionOptions, "limits" | "maxResultBytes"> = {}
): ResultLimitResult<T> {
  const limit = resolveMaxBytes(options);
  const bytes = serializeResultBytes(value);
  if (bytes <= limit) {
    return { result: value, bytes, truncated: false };
  }
  if (isPlainObject(value) && Array.isArray(value.items)) {
    const fitted = fitObjectItems(value, value.items, limit);
    if (fitted) return fitted as ResultLimitResult<T>;
  }
  if (Array.isArray(value)) {
    let low = 0;
    let high = value.length;
    let best: { result: unknown[]; bytes: number } | undefined;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = value.slice(0, mid);
      const candidateBytes = serializeResultBytes(candidate);
      if (candidateBytes <= limit) {
        best = { result: candidate, bytes: candidateBytes };
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best) {
      return {
        result: best.result as T,
        bytes: best.bytes,
        truncated: true,
      };
    }
    const fallback = fallbackTruncated(stringifyResult(value, "[]") ?? "[]", limit);
    return fallback as ResultLimitResult<T>;
  }
  if (typeof value === "string") {
    const characters = [...value];
    let low = 0;
    let high = characters.length;
    let best = "";
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = characters.slice(0, mid).join("");
      if (serializeResultBytes(candidate) <= limit) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return {
      result: best as T,
      bytes: serializeResultBytes(best),
      truncated: true,
    };
  }
  const serialized = stringifyResult(value, "null") ?? "null";
  const fallback = fallbackTruncated(serialized, limit);
  return fallback as ResultLimitResult<T>;
}

/**
 * @description Projects a result and returns projection metadata.
 * @summary Validates the requested view and field selectors (rejecting reserved
 * prototype segments), applies own-property field selection with dotted paths,
 * prunes non-JSON values for non-full views, and enforces the maximum result
 * size.
 *
 * @template T Result payload type.
 * @param {T} result Result value to project.
 * @param {ControlResultProjectionOptions} [options] Projection options.
 * @returns {ControlProjectedResult<T>} Projected result with bytes, truncation,
 * and view metadata.
 * @throws {ControlError} With code `VALIDATION` for invalid view, fields, or
 * byte limit.
 * @function projectResultWithMeta
 * @memberOf module:integrations.control
 */
export function projectResultWithMeta<T = unknown>(
  result: T,
  options: ControlResultProjectionOptions = {}
): ControlProjectedResult<T> {
  const view: ControlResultView = options.view ?? "compact";
  if (!(CONTROL_RESULT_VIEWS as readonly string[]).includes(view)) {
    throw controlError(
      "VALIDATION",
      `result view must be one of ${CONTROL_RESULT_VIEWS.join(", ")}`
    );
  }
  const fields = validateFields(options.fields);
  let projected: unknown = result;
  if (fields !== undefined) {
    projected = pickFields(projected, fields);
  }
  if (view !== "full") {
    projected = pruneValue(projected, new WeakSet());
  }
  const limited = enforceResultLimit(projected as T, options);
  return {
    result: limited.result,
    bytes: limited.bytes,
    truncated: limited.truncated,
    view,
  };
}

/**
 * @description Projects a result and returns only the projected payload.
 * @template T Result payload type.
 * @param {T} result Result value to project.
 * @param {ControlResultProjectionOptions} [options] Projection options.
 * @returns {T} Projected result payload.
 * @function projectResult
 * @memberOf module:integrations.control
 */
export function projectResult<T = unknown>(
  result: T,
  options: ControlResultProjectionOptions = {}
): T {
  return projectResultWithMeta(result, options).result;
}

/**
 * @description Alias of {@link serializeResultBytes}.
 * @summary Convenience export for estimating serialized result size.
 *
 * @constant
 * @type {function(unknown): number}
 * @memberOf module:integrations.control
 */
export const estimateResultBytes = serializeResultBytes;
