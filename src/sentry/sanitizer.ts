import {
  SentryBinaryValue,
  SentryCircularValue,
  SentryDefaultRedactionReplacement,
  SentryMaxDepthValue,
  SentryReservedKeys,
  SentrySensitiveKeys,
  SentrySensitivePatterns,
  SentryUnreadableValue,
} from "./constants";
import type { SentrySanitizerOptions } from "./types";

/** Default traversal depth limit used by {@link sanitizeSentryValue}. */
const DEFAULT_MAX_DEPTH = 12;

/** Keys skipped at every nesting depth to avoid prototype pollution and serialization hooks. */
const UNSAFE_KEYS = new Set([
  "__proto__",
  "toJSON",
  "constructor",
  "prototype",
]);

/** Cache of compiled sensitive-value patterns keyed by joined pattern sources. */
const patternCache = new Map<string, RegExp[]>();

/**
 * @description Normalizes a key for sensitive-name comparison.
 * @summary Lowercases the key and strips every non-alphanumeric character, so
 * `clientSecret`, `client_secret`, and `X-Api-Key` match case-insensitively
 * and independent of separators.
 * @param {string} key - Raw attribute/key name.
 * @returns {string} Normalized alphanumeric lowercase key.
 * @function normalizeSentryKey
 */
export function normalizeSentryKey(key: string): string {
  return String(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * @description Resolves the configured redaction replacement marker.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {string} Configured replacement or `"[REDACTED]"`.
 */
function replacementOf(options?: SentrySanitizerOptions): string {
  return (
    options?.replacement ??
    SentryDefaultRedactionReplacement
  );
}

/**
 * @description Builds the set of literal marker strings that must pass through
 * sanitization unchanged.
 * @summary Always contains `"[REDACTED]"` and the configured replacement, plus
 * any non-empty `preservedRedactions`. This is what guarantees the sanitizer
 * never un-redacts an already-redacted value.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {Set<string>} Preserved marker strings.
 */
function preservedMarkersOf(options?: SentrySanitizerOptions): Set<string> {
  const markers = new Set<string>([
    SentryDefaultRedactionReplacement,
    replacementOf(options),
  ]);
  const configured = options?.preservedRedactions;
  if (Array.isArray(configured)) {
    configured.forEach((marker) => {
      if (typeof marker === "string" && marker.length) markers.add(marker);
    });
  }
  return markers;
}

/**
 * @description Compiles and caches sensitive-string patterns.
 * @summary Uses configured `patterns` when provided (even an empty array),
 * otherwise {@link SentrySensitivePatterns}; compiles each non-empty string
 * with the `gi` flags and silently skips invalid expressions. Results are
 * cached by joined pattern source.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {RegExp[]} Compiled patterns.
 */
function compiledPatterns(options?: SentrySanitizerOptions): RegExp[] {
  const sources =
    Array.isArray(options?.patterns) && options?.patterns
      ? options.patterns
      : SentrySensitivePatterns;
  const cacheKey = sources.join("\u0000");
  const cached = patternCache.get(cacheKey);
  if (cached) return cached;
  const compiled: RegExp[] = [];
  sources.forEach((source) => {
    if (typeof source !== "string" || !source.length) return;
    try {
      compiled.push(new RegExp(source, "gi"));
    } catch {
      return;
    }
  });
  patternCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * @description Returns the normalized configured sensitive key list.
 * @summary Uses `options.keys` when provided, otherwise
 * {@link SentrySensitiveKeys}; drops empty entries and normalizes the rest.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {string[]} Normalized sensitive keys.
 */
function configuredKeys(options?: SentrySanitizerOptions): string[] {
  const keys =
    Array.isArray(options?.keys) && options?.keys
      ? options.keys
      : SentrySensitiveKeys;
  return keys
    .filter((key): key is string => typeof key === "string" && key.length > 0)
    .map(normalizeSentryKey)
    .filter((key) => key.length > 0);
}

/**
 * @description Checks whether a key name is sensitive.
 * @summary Normalizes the candidate and matches either exact normalized
 * equality or, for configured keys of length four or more, prefix/suffix
 * containment (covering variants like `userPassword` or `x-api-key`).
 * @param {string} key - Candidate key name.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {boolean} `true` when the key should be redacted.
 */
function isSensitiveKey(key: string, options?: SentrySanitizerOptions): boolean {
  const normalized = normalizeSentryKey(key);
  if (!normalized) return false;
  return configuredKeys(options).some(
    (configured) =>
      normalized === configured ||
      (configured.length >= 4 &&
        (normalized.startsWith(configured) ||
          normalized.endsWith(configured)))
  );
}

/**
 * @description Sanitizes a string with the configured sensitive patterns.
 * @summary Empty strings pass through unchanged; exact preserved marker strings
 * (`"[REDACTED]"`, configured replacement, or `preservedRedactions`) are
 * returned unchanged so redaction is never undone. Every compiled pattern is
 * applied with the configured replacement; errors are swallowed and the
 * current partial result is returned.
 * @param {string} value - Original string.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {string} Sanitized string.
 * @function sanitizeSentryString
 */
export function sanitizeSentryString(
  value: string,
  options?: SentrySanitizerOptions
): string {
  if (typeof value !== "string" || value.length === 0) return value;
  const markers = preservedMarkersOf(options);
  if (markers.has(value)) return value;
  const replacement = replacementOf(options);
  let result = value;
  try {
    compiledPatterns(options).forEach((pattern) => {
      try {
        result = result.replace(pattern, () => replacement);
      } catch {
        return;
      }
    });
  } catch {
    return result;
  }
  return result;
}

/**
 * @description Converts an `Error` to a sanitized plain object.
 * @summary Keeps sanitized `name`, `message`, and `stack` plus a primitive
 * `code` when present. Throwing accessors are replaced with `"[Unreadable]"`;
 * if reading `stack` throws, the partially built result is returned.
 * @param {Error} error - Error to sanitize.
 * @param {SentrySanitizerOptions | undefined} options - Sanitizer options.
 * @returns {Record<string, unknown>} Sanitized error fields.
 */
function sanitizeErrorObject(
  error: Error,
  options: SentrySanitizerOptions | undefined
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  try {
    if (typeof error.name === "string") {
      result.name = sanitizeSentryString(error.name, options);
    }
  } catch {
    result.name = SentryUnreadableValue;
  }
  try {
    if (typeof error.message === "string") {
      result.message = sanitizeSentryString(error.message, options);
    }
  } catch {
    result.message = SentryUnreadableValue;
  }
  try {
    if (typeof error.stack === "string") {
      result.stack = sanitizeSentryString(error.stack, options);
    }
  } catch {
    return result;
  }
  try {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number" || typeof code === "boolean") {
      result.code = code;
    } else if (typeof code === "string") {
      result.code = sanitizeSentryString(code, options);
    }
  } catch {
    return result;
  }
  return result;
}

/**
 * @description Deep-sanitizes an arbitrary value for Sentry egress.
 * @summary Primitives are sanitized/stringified (non-finite numbers become
 * strings, bigint becomes a string, functions/symbols are dropped). Objects are
 * walked with a depth limit (`[MaxDepth]`) and cycle tracking (`[Circular]`):
 * `Date` → ISO or `[Unreadable]`; `RegExp` → sanitized string; `Error` →
 * {@link sanitizeErrorObject}; `ArrayBuffer`/views → `[Binary]`; arrays, maps
 * (string keys), sets, and plain objects recursively. Sensitive keys are
 * replaced unless already holding a preserved marker; unsafe keys are always
 * dropped; {@link SentryReservedKeys} are stripped at depth `0` only. Throwing
 * getters and conversion failures become `[Unreadable]`; this function never
 * throws.
 * @param {unknown} value - Value to sanitize.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @param {number} [depth=0] - Current recursion depth.
 * @param {WeakSet<object>} [seen] - Visited object set for cycle detection.
 * @returns {unknown} Sanitized value.
 * @function sanitizeSentryValue
 */
export function sanitizeSentryValue(
  value: unknown,
  options?: SentrySanitizerOptions,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === "string") return sanitizeSentryString(value, options);
  if (typeof value === "number")
    return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;

  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (depth >= maxDepth) return SentryMaxDepthValue;

  const objectValue = value as object;
  if (seen.has(objectValue)) return SentryCircularValue;
  seen.add(objectValue);

  try {
    if (value instanceof Date) {
      try {
        return Number.isNaN(value.getTime())
          ? SentryUnreadableValue
          : value.toISOString();
      } catch {
        return SentryUnreadableValue;
      }
    }
    if (value instanceof RegExp) {
      return sanitizeSentryString(String(value), options);
    }
    if (value instanceof Error) {
      return sanitizeErrorObject(value, options);
    }
    if (
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value)
    ) {
      return SentryBinaryValue;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        try {
          const item = sanitizeSentryValue(value[index], options, depth + 1, seen);
          items.push(item === undefined ? SentryUnreadableValue : item);
        } catch {
          items.push(SentryUnreadableValue);
        }
      }
      return items;
    }
    if (value instanceof Map) {
      const result: Record<string, unknown> = {};
      try {
        value.forEach((entryValue, entryKey) => {
          const key = String(entryKey);
          if (UNSAFE_KEYS.has(key)) return;
          if (isSensitiveKey(key, options)) {
            result[key] = replacementOf(options);
            return;
          }
          const sanitized = sanitizeSentryValue(
            entryValue,
            options,
            depth + 1,
            seen
          );
          if (sanitized !== undefined) result[key] = sanitized;
        });
      } catch {
        return SentryUnreadableValue;
      }
      return result;
    }
    if (value instanceof Set) {
      const result: unknown[] = [];
      try {
        value.forEach((entry) => {
          const sanitized = sanitizeSentryValue(entry, options, depth + 1, seen);
          result.push(
            sanitized === undefined ? SentryUnreadableValue : sanitized
          );
        });
      } catch {
        return SentryUnreadableValue;
      }
      return result;
    }

    const markers = preservedMarkersOf(options);
    const replacement = replacementOf(options);
    const result: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(objectValue);
    } catch {
      return SentryUnreadableValue;
    }
    keys.forEach((key) => {
      if (UNSAFE_KEYS.has(key)) return;
      if (depth === 0 && SentryReservedKeys.has(key)) return;
      if (isSensitiveKey(key, options)) {
        let existing: unknown;
        try {
          existing = (objectValue as Record<string, unknown>)[key];
        } catch {
          existing = undefined;
        }
        result[key] =
          typeof existing === "string" && markers.has(existing)
            ? existing
            : replacement;
        return;
      }
      let raw: unknown;
      try {
        raw = (objectValue as Record<string, unknown>)[key];
      } catch {
        result[key] = SentryUnreadableValue;
        return;
      }
      try {
        const sanitized = sanitizeSentryValue(raw, options, depth + 1, seen);
        if (sanitized !== undefined) result[key] = sanitized;
      } catch {
        result[key] = SentryUnreadableValue;
      }
    });
    return result;
  } catch {
    return SentryUnreadableValue;
  }
}

function isSentryErrorLike(value: unknown): value is Error {
  if (!value || typeof value !== "object") return false;
  try {
    if (value instanceof Error) return true;
  } catch {
    return false;
  }
  try {
    return Object.prototype.toString.call(value) === "[object Error]";
  } catch {
    return false;
  }
}

/**
 * @description Produces a sanitized, Sentry-safe copy of a thrown value for egress.
 * @summary Error-like values (native `instanceof Error` or the cross-realm
 * `[object Error]` tag) are cloned into a new `Error` carrying sanitized `name`,
 * `message`, `stack`, and primitive `code` when present, plus enumerable own
 * extra fields sanitized through {@link sanitizeSentryAttributes}. Unsafe keys
 * (`__proto__`, `toJSON`, `constructor`, `prototype`) are dropped, throwing
 * accessors become `[Unreadable]`, and the original error identity is never
 * forwarded. Non-error thrown values are routed through
 * {@link sanitizeSentryValue}. This function never throws and never returns raw
 * secrets; failure to construct the clone falls back to `[Unreadable]`.
 * @param {unknown} error - Thrown or captured value to sanitize.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options controlling keys, patterns, replacement, preserved markers, and depth.
 * @returns {unknown} A sanitized `Error` clone for error-like input, or the sanitized value.
 * @function sanitizeSentryException
 */
export function sanitizeSentryException(
  error: unknown,
  options?: SentrySanitizerOptions
): unknown {
  if (!isSentryErrorLike(error)) {
    try {
      return sanitizeSentryValue(error, options, 0, new WeakSet());
    } catch {
      return SentryUnreadableValue;
    }
  }
  const fields = sanitizeErrorObject(error, options);
  let sanitized: Error;
  try {
    sanitized = new Error(
      typeof fields.message === "string" ? fields.message : ""
    );
  } catch {
    return SentryUnreadableValue;
  }
  try {
    if (typeof fields.name === "string" && fields.name.length) {
      sanitized.name = fields.name;
    }
    if (typeof fields.stack === "string") {
      sanitized.stack = fields.stack;
    }
    if (Object.prototype.hasOwnProperty.call(fields, "code")) {
      (sanitized as Error & { code?: unknown }).code = fields.code;
    }
  } catch {
    return sanitized;
  }
  const extras: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(error);
  } catch {
    return sanitized;
  }
  keys.forEach((key) => {
    if (
      key === "name" ||
      key === "message" ||
      key === "stack" ||
      key === "code" ||
      UNSAFE_KEYS.has(key)
    ) {
      return;
    }
    try {
      extras[key] = (error as unknown as Record<string, unknown>)[key];
    } catch {
      extras[key] = SentryUnreadableValue;
    }
  });
  const safeExtras = sanitizeSentryAttributes(extras, options);
  Object.keys(safeExtras).forEach((key) => {
    if (UNSAFE_KEYS.has(key)) return;
    try {
      (sanitized as unknown as Record<string, unknown>)[key] = safeExtras[key];
    } catch {
      return;
    }
  });
  return sanitized;
}

/**
 * @description Sanitizes a metadata/attribute bag into a plain record.
 * @summary Returns `{}` for non-object input or when sanitization fails. Runs
 * {@link sanitizeSentryValue} at depth `0` with fresh cycle tracking; an array
 * result is wrapped as `{ value: array }` and non-object results become `{}`.
 * @param {unknown} attributes - Metadata bag to sanitize.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {Record<string, unknown>} Sanitized attribute map.
 * @function sanitizeSentryAttributes
 */
export function sanitizeSentryAttributes(
  attributes: unknown,
  options?: SentrySanitizerOptions
): Record<string, unknown> {
  if (!attributes || typeof attributes !== "object") return {};
  try {
    const sanitized = sanitizeSentryValue(attributes, options, 0, new WeakSet());
    if (Array.isArray(sanitized)) return { value: sanitized };
    if (sanitized && typeof sanitized === "object") {
      return sanitized as Record<string, unknown>;
    }
  } catch {
    return {};
  }
  return {};
}

/**
 * @description Sanitizes an error stack trace string.
 * @summary Returns `undefined` for missing/empty/non-string stacks; otherwise
 * applies {@link sanitizeSentryString}.
 * @param {string | undefined} stack - Raw stack trace.
 * @param {SentrySanitizerOptions} [options] - Sanitizer options.
 * @returns {string | undefined} Sanitized stack trace or `undefined`.
 * @function sanitizeSentryStack
 */
export function sanitizeSentryStack(
  stack: string | undefined,
  options?: SentrySanitizerOptions
): string | undefined {
  if (typeof stack !== "string" || !stack.length) return undefined;
  return sanitizeSentryString(stack, options);
}
