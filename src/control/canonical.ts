import { controlError } from "./errors";

function canonicalize(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value as number)) return "null";
    return JSON.stringify(value);
  }
  if (type === "boolean") return value ? "true" : "false";
  if (type === "undefined" || type === "function" || type === "symbol") {
    return "null";
  }
  if (type === "bigint") {
    return JSON.stringify((value as bigint).toString());
  }
  if (seen.has(value as object)) {
    throw controlError("VALIDATION", "value contains a circular reference");
  }
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => canonicalize(entry, seen)).join(",")}]`;
    }
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalize(object[key], seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value as object);
  }
}

/**
 * @description Serializes a value to deterministic canonical JSON.
 * @summary Recursively sorts object keys, omits `undefined` properties, encodes
 * `bigint` values as strings, maps non-finite numbers and unsupported primitive
 * types to `null`, and throws a `VALIDATION` {@link ControlError} on circular
 * references. The output is stable for hashing, idempotency keys, and manifest
 * revisions.
 *
 * @param {unknown} value Value to serialize.
 * @returns {string} Canonical JSON representation of the value.
 * @function canonicalJson
 * @memberOf module:integrations.control
 */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, new WeakSet());
}
