// Normalization, scoping, and JSON-safety for the cache service (P2-07).
// Validation is fail-closed: an invalid provider, TTL, key, scope, or a
// non-JSON-safe value is rejected before it reaches a driver.

import { CacheSerializationError, CacheValidationError } from "./errors";
import {
  CACHE_DEFAULT_MAX_ENTRIES,
  CACHE_DEFAULT_TTL_MS,
  CACHE_FORBIDDEN_KEY_SEGMENTS,
  CACHE_MAX_KEY_LENGTH,
  CACHE_MAX_NAME_LENGTH,
  CACHE_MAX_TTL_MS,
  CACHE_PROVIDERS,
  type CacheConfig,
  type CacheJsonValue,
  type CacheProviderId,
  type CacheScopeSpec,
  type ResolvedCacheConfig,
} from "./types";

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function positiveIntegerOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isFinite(numeric) &&
    Number.isInteger(numeric) &&
    numeric > 0
    ? numeric
    : undefined;
}

/** Resolves a provider id, defaulting to the in-memory baseline. */
export function normalizeCacheProvider(
  provider: unknown
): CacheProviderId {
  if (provider === undefined || provider === null || provider === "") {
    return "memory";
  }
  if (
    typeof provider === "string" &&
    (CACHE_PROVIDERS as readonly string[]).includes(provider)
  ) {
    return provider as CacheProviderId;
  }
  throw new CacheValidationError(
    `Invalid cache provider '${String(provider)}'; expected one of ${CACHE_PROVIDERS.join(", ")}`
  );
}

/**
 * Resolves a cache configuration with defaults applied. Invalid name, provider,
 * TTL, or max-entry values fail closed.
 */
export function normalizeCacheConfig(
  config: CacheConfig = {}
): ResolvedCacheConfig {
  const name = textOf(config.name) ?? "cache";
  if (name.length > CACHE_MAX_NAME_LENGTH) {
    throw new CacheValidationError(
      `Cache name must be at most ${CACHE_MAX_NAME_LENGTH} characters`
    );
  }

  const provider = normalizeCacheProvider(config.provider);
  const namespace = textOf(config.namespace);

  const defaultTtlMs =
    config.defaultTtlMs === undefined
      ? CACHE_DEFAULT_TTL_MS
      : normalizeTtlMs(config.defaultTtlMs, CACHE_DEFAULT_TTL_MS);

  const maxEntries =
    config.maxEntries === undefined
      ? CACHE_DEFAULT_MAX_ENTRIES
      : positiveIntegerOf(config.maxEntries);
  if (maxEntries === undefined) {
    throw new CacheValidationError(`Invalid cache maxEntries value`);
  }

  return {
    id: textOf(config.id),
    name,
    provider,
    namespace,
    defaultTtlMs,
    maxEntries,
  };
}

/**
 * Validates and resolves an explicit TTL. `0` disables expiry; negative and
 * non-integer values are rejected.
 */
export function normalizeTtlMs(
  ttlMs: unknown,
  defaultTtlMs = CACHE_DEFAULT_TTL_MS
): number {
  if (ttlMs === undefined || ttlMs === null) return defaultTtlMs;
  const numeric = typeof ttlMs === "string" ? Number(ttlMs) : ttlMs;
  if (
    typeof numeric !== "number" ||
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 0
  ) {
    throw new CacheValidationError(
      `Invalid cache TTL '${String(ttlMs)}'; expected a non-negative integer of milliseconds`
    );
  }
  if (numeric > CACHE_MAX_TTL_MS) {
    throw new CacheValidationError(
      `Cache TTL must be at most ${CACHE_MAX_TTL_MS} milliseconds`
    );
  }
  return numeric;
}

/**
 * Validates a cache key. Empty, over-long, and prototype-polluting segment keys
 * are rejected.
 */
export function assertCacheKey(key: unknown): string {
  if (typeof key !== "string" || key.trim() === "") {
    throw new CacheValidationError("Cache key must be a non-empty string");
  }
  if (key.length > CACHE_MAX_KEY_LENGTH) {
    throw new CacheValidationError(
      `Cache key must be at most ${CACHE_MAX_KEY_LENGTH} characters`
    );
  }
  const segments = key.split(/[/:.]/).map((segment) => segment.trim());
  for (const segment of segments) {
    if (
      (CACHE_FORBIDDEN_KEY_SEGMENTS as readonly string[]).includes(segment)
    ) {
      throw new CacheValidationError(
        `Cache key contains a forbidden segment '${segment}'`
      );
    }
  }
  return key;
}

function encodedSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Composes a scoped key. With no namespace or owner the key is returned as-is so
 * an unscoped service addresses the driver's native keyspace; a scoped service
 * prefixes a stable, collision-safe `cache:<namespace>:<owner>:<key>` form.
 */
export function composeCacheKey(
  key: string,
  scope?: CacheScopeSpec | null,
  namespace?: string
): string {
  assertCacheKey(key);
  const resolvedNamespace = textOf(scope?.namespace) ?? textOf(namespace);
  const owner = textOf(scope?.owner);
  if (!resolvedNamespace && !owner) return key;
  return [
    "cache",
    resolvedNamespace ? encodedSegment(resolvedNamespace) : "_",
    owner ? encodedSegment(owner) : "_",
    encodedSegment(key),
  ].join(":");
}

/** Validates an optional scope, rejecting non-string owner/namespace values. */
export function normalizeCacheScope(
  scope?: CacheScopeSpec | null
): CacheScopeSpec | undefined {
  if (scope === undefined || scope === null) return undefined;
  for (const [field, value] of [
    ["owner", scope.owner],
    ["namespace", scope.namespace],
  ] as const) {
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new CacheValidationError(`Invalid cache scope ${field}`);
    }
  }
  return { owner: scope.owner ?? null, namespace: scope.namespace ?? null };
}

function cloneJsonValue(
  value: unknown,
  seen: Set<object>,
  path: string
): CacheJsonValue {
  if (value === null) return null;

  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new CacheSerializationError(
          `Cache value at ${path} is not a finite number`
        );
      }
      return value;
    case "undefined":
      throw new CacheSerializationError(
        `Cache value at ${path} is undefined and not JSON-safe`
      );
    case "bigint":
    case "function":
    case "symbol":
      throw new CacheSerializationError(
        `Cache value at ${path} is a ${typeof value} and not JSON-safe`
      );
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new CacheSerializationError(
        `Cache value at ${path} contains a circular reference`
      );
    }
    seen.add(value);
    const out: CacheJsonValue[] = value.map((member, index) =>
      cloneJsonValue(member, seen, `${path}[${index}]`)
    );
    seen.delete(value);
    return out;
  }

  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CacheSerializationError(
        `Cache value at ${path} is not a plain object`
      );
    }
    if (seen.has(value)) {
      throw new CacheSerializationError(
        `Cache value at ${path} contains a circular reference`
      );
    }
    seen.add(value);
    const out: { [key: string]: CacheJsonValue } = {};
    for (const [memberKey, memberValue] of Object.entries(value)) {
      if (memberValue === undefined) continue;
      out[memberKey] = cloneJsonValue(
        memberValue,
        seen,
        `${path}.${memberKey}`
      );
    }
    seen.delete(value);
    return out;
  }

  throw new CacheSerializationError(
    `Cache value at ${path} is not JSON-safe`
  );
}

/**
 * Clones a value into a plain JSON-safe shape, rejecting cycles, functions,
 * symbols, bigints, non-finite numbers, and class instances.
 */
export function cloneCacheJsonValue(value: unknown): CacheJsonValue {
  return cloneJsonValue(value, new Set<object>(), "$");
}

/** Whether a value can be stored by the cache service. */
export function isCacheJsonSafe(value: unknown): boolean {
  try {
    cloneCacheJsonValue(value);
    return true;
  } catch {
    return false;
  }
}
