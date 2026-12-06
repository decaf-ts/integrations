// JSON-safe contracts for the reusable cache service (P2-07). The document
// carries configuration only; no live Mastra cache, socket, or secret value is
// ever stored in it. A provider driver is injected at execution time and an
// unbound provider fails closed.

/** Provider identifiers the cache service can boot. */
export const CACHE_PROVIDERS = ["memory", "mastra"] as const;

/** A concrete cache provider id. */
export type CacheProviderId = (typeof CACHE_PROVIDERS)[number];

/** Default lifetime for a cache entry, in milliseconds (5 minutes). */
export const CACHE_DEFAULT_TTL_MS = 300_000;

/** Lifetime used when an entry must persist until deleted or evicted. */
export const CACHE_NO_TTL_MS = 0;

/** Longest accepted explicit TTL, in milliseconds (1 year). */
export const CACHE_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** Default maximum number of entries for the in-memory baseline. */
export const CACHE_DEFAULT_MAX_ENTRIES = 1000;

/** Maximum accepted cache key length, in characters. */
export const CACHE_MAX_KEY_LENGTH = 512;

/** Maximum accepted cache-profile name length, in characters. */
export const CACHE_MAX_NAME_LENGTH = 200;

/** Key segments that are rejected to avoid prototype pollution. */
export const CACHE_FORBIDDEN_KEY_SEGMENTS = [
  "__proto__",
  "prototype",
  "constructor",
] as const;

/**
 * A JSON-safe value a cache entry may hold. Only primitives, arrays, and plain
 * objects are accepted; the service validates and clones every value before it
 * reaches a driver.
 */
export type CacheJsonValue =
  | null
  | boolean
  | number
  | string
  | CacheJsonValue[]
  | { [key: string]: CacheJsonValue };

/** Per-entry write options. */
export interface CacheSetOptions {
  /** Lifetime for this entry in milliseconds. `0` persists until eviction. */
  ttlMs?: number;
}

/** Range used by {@link CacheDriver.listFromTo}. */
export interface CacheListRange {
  /** Inclusive start index. Defaults to `0`. */
  from?: number;
  /** Inclusive end index. Omitted or negative reads to the end of the list. */
  to?: number;
}

/** Owner/namespace scope for a cache read or write. */
export interface CacheScopeSpec {
  owner?: string | null;
  namespace?: string | null;
}

/** Normalized, JSON-safe cache configuration. */
export interface CacheConfig {
  /** Stable profile id (assigned when persisted by a host). */
  id?: string;
  /** Human-readable profile name. */
  name?: string;
  /** Provider id. Defaults to `memory`. */
  provider?: CacheProviderId;
  /** Namespace prefixed to every key written through this service. */
  namespace?: string;
  /** Default entry lifetime in milliseconds. */
  defaultTtlMs?: number;
  /** Maximum entries kept by an in-memory driver. */
  maxEntries?: number;
}

/** A resolved cache configuration with defaults applied. */
export interface ResolvedCacheConfig {
  id?: string;
  name: string;
  provider: CacheProviderId;
  namespace?: string;
  defaultTtlMs: number;
  maxEntries: number;
}

/** A single cache entry returned by a driver. */
export interface CacheEntry<T = CacheJsonValue> {
  key: string;
  value: T;
  /** Absolute expiry, or `undefined` when the entry never expires. */
  expiresAt?: Date;
}

/** Cache hit/miss counters accumulated by a service instance. */
export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  /** Current entry count when the driver can report it. */
  size?: number;
}

/**
 * The provider-agnostic cache driver contract. It mirrors the public surface of
 * Mastra's `MastraServerCache` so a Mastra server cache can be wrapped directly
 * (see `@decaf-ts/as-graph/mastra`), while the in-memory baseline and host
 * drivers implement the same shape.
 */
export interface CacheDriver {
  /** Reads a key, returning `undefined` on a miss or expiry. */
  get(key: string): Promise<unknown>;
  /** Writes a value with an optional per-entry TTL in milliseconds. */
  set(key: string, value: unknown, ttlMs?: number): Promise<void>;
  /** Removes a key. */
  delete(key: string): Promise<void>;
  /** Removes every key. */
  clear(): Promise<void>;
  /** Atomically increments a counter, returning the new value. */
  increment(key: string): Promise<number>;
  /** Length of the list stored at `key`. */
  listLength(key: string): Promise<number>;
  /** Appends a value to the list stored at `key`. */
  listPush(key: string, value: unknown): Promise<void>;
  /** Reads a slice of the list stored at `key`. */
  listFromTo(key: string, from: number, to?: number): Promise<unknown[]>;
  /**
   * Atomically allocates the next index from `counterKey` and appends `value`
   * (with `index` set to the allocated index) to the list at `listKey`.
   */
  listPushIndexed?(
    listKey: string,
    counterKey: string,
    value: Record<string, unknown>,
    ttlMs?: number
  ): Promise<number>;
}
