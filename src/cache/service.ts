// Provider-agnostic cache service (P2-07). It owns key scoping, JSON-safety,
// TTL resolution, and hit/miss accounting, and delegates storage to an injected
// {@link CacheDriver}. The in-memory baseline is created for the `memory`
// provider; a production provider (for example a Mastra server cache wrapped in
// `@decaf-ts/as-graph/mastra`) is injected by the host. An unbound provider
// fails closed.

import {
  CacheBindingError,
  CacheSerializationError,
  CacheValidationError,
} from "./errors";
import {
  cloneCacheJsonValue,
  composeCacheKey,
  normalizeCacheConfig,
  normalizeCacheProvider,
  normalizeCacheScope,
  normalizeTtlMs,
} from "./config";
import { InMemoryCacheDriver, isCacheDriver } from "./driver";
import {
  type CacheConfig,
  type CacheDriver,
  type CacheJsonValue,
  type CacheProviderId,
  type CacheSetOptions,
  type CacheScopeSpec,
  type CacheStats,
  type ResolvedCacheConfig,
} from "./types";

/** Options accepted by {@link CacheService}. */
export interface CacheServiceOptions {
  /** Injected storage driver. Required for a non-`memory` provider. */
  driver?: CacheDriver;
  /** Cache configuration; defaults are applied. */
  config?: CacheConfig;
  /** Default owner/namespace scope applied to every operation. */
  scope?: CacheScopeSpec;
  /** Provider id override; defaults to the configured provider. */
  provider?: CacheProviderId;
}

/**
 * A Decaf-facing cache service over a pluggable driver. It never stores a live
 * driver, socket, or secret in a document; config is JSON-safe and the driver is
 * injected at execution time.
 */
export class CacheService {
  private readonly configured: ResolvedCacheConfig;
  private readonly defaultScope?: CacheScopeSpec;
  private readonly injectedDriver?: CacheDriver;
  private readonly memoryDriver?: InMemoryCacheDriver;
  private hits = 0;
  private misses = 0;

  constructor(options: CacheServiceOptions = {}) {
    const resolved = normalizeCacheConfig(options.config);
    this.configured = {
      ...resolved,
      provider:
        options.provider === undefined
          ? resolved.provider
          : normalizeCacheProvider(options.provider),
    };
    this.defaultScope = normalizeCacheScope(options.scope);

    if (options.driver !== undefined) {
      if (!isCacheDriver(options.driver)) {
        throw new CacheBindingError(
          "Injected cache driver does not implement the CacheDriver contract"
        );
      }
      this.injectedDriver = options.driver;
    } else if (this.configured.provider === "memory") {
      this.memoryDriver = new InMemoryCacheDriver({
        maxEntries: this.configured.maxEntries,
        defaultTtlMs: this.configured.defaultTtlMs,
      });
    }
  }

  /** The resolved configuration (no live objects). */
  get config(): ResolvedCacheConfig {
    return { ...this.configured };
  }

  /** The active provider id. */
  get provider(): CacheProviderId {
    return this.configured.provider;
  }

  /** Whether a driver is bound for the active provider. */
  get hasDriver(): boolean {
    return (
      this.injectedDriver !== undefined || this.memoryDriver !== undefined
    );
  }

  private requireDriver(operation: string): CacheDriver {
    const driver = this.injectedDriver ?? this.memoryDriver;
    if (!driver) {
      throw new CacheBindingError(
        `Cache provider '${this.configured.provider}' has no bound driver; cannot ${operation}. Inject a driver (see @decaf-ts/as-graph/mastra) or use the memory provider.`
      );
    }
    return driver;
  }

  private resolveScope(scope?: CacheScopeSpec | null): CacheScopeSpec | undefined {
    const normalized = normalizeCacheScope(scope);
    if (!normalized) return this.defaultScope;
    return {
      owner: normalized.owner ?? this.defaultScope?.owner ?? null,
      namespace:
        normalized.namespace ?? this.defaultScope?.namespace ?? null,
    };
  }

  /** Composes the fully-qualified key for a scope. */
  scopedKey(key: string, scope?: CacheScopeSpec | null): string {
    return composeCacheKey(
      key,
      this.resolveScope(scope),
      this.configured.namespace
    );
  }

  private resolveTtl(ttlMs?: number): number {
    return normalizeTtlMs(ttlMs, this.configured.defaultTtlMs);
  }

  /** Reads a value, returning `undefined` on a miss. */
  async get<T = CacheJsonValue>(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<T | undefined> {
    const driver = this.requireDriver("read");
    const raw = await driver.get(this.scopedKey(key, scope));
    if (raw === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    if (isPlainJsonValue(raw)) return cloneCacheJsonValue(raw) as T;
    throw new CacheSerializationError(
      `Cache value for key '${key}' is not a JSON-safe value`
    );
  }

  /** Writes a JSON-safe value with an optional TTL. */
  async set<T>(
    key: string,
    value: T,
    options: CacheSetOptions = {},
    scope?: CacheScopeSpec | null
  ): Promise<void> {
    const driver = this.requireDriver("write");
    const safe = cloneCacheJsonValue(value);
    await driver.set(
      this.scopedKey(key, scope),
      safe,
      this.resolveTtl(options.ttlMs)
    );
  }

  /** Removes a key. */
  async delete(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<void> {
    await this.requireDriver("delete").delete(this.scopedKey(key, scope));
  }

  /** Removes every key in the driver. */
  async clear(): Promise<void> {
    await this.requireDriver("clear").clear();
  }

  /** Whether a key currently resolves. */
  async has(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<boolean> {
    const found = await this.tryGet(key, scope);
    return found !== undefined;
  }

  private async tryGet(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<unknown> {
    const driver = this.requireDriver("read");
    const raw = await driver.get(this.scopedKey(key, scope));
    if (raw === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return raw;
  }

  /**
   * Reads a key, and on a miss invokes `factory`, stores its result, and returns
   * it. Concurrent callers are not coalesced; pass an idempotent factory when
   * that matters.
   */
  async getOrSet<T = CacheJsonValue>(
    key: string,
    factory: () => T | Promise<T>,
    options: CacheSetOptions = {},
    scope?: CacheScopeSpec | null
  ): Promise<T> {
    const existing = await this.get<T>(key, scope);
    if (existing !== undefined) return existing;
    const produced = await factory();
    await this.set(key, produced, options, scope);
    return produced as T;
  }

  /** Atomically increments a counter, returning the new value. */
  async increment(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<number> {
    return this.requireDriver("increment").increment(
      this.scopedKey(key, scope)
    );
  }

  /** Length of the list stored at `key`. */
  async listLength(
    key: string,
    scope?: CacheScopeSpec | null
  ): Promise<number> {
    return this.requireDriver("listLength").listLength(
      this.scopedKey(key, scope)
    );
  }

  /** Appends a JSON-safe value to a list. */
  async listPush(
    key: string,
    value: unknown,
    scope?: CacheScopeSpec | null
  ): Promise<void> {
    const driver = this.requireDriver("listPush");
    await driver.listPush(
      this.scopedKey(key, scope),
      cloneCacheJsonValue(value)
    );
  }

  /** Reads a slice of a list. */
  async listRange<T = CacheJsonValue>(
    key: string,
    from = 0,
    to?: number,
    scope?: CacheScopeSpec | null
  ): Promise<T[]> {
    const driver = this.requireDriver("listRange");
    const raw = await driver.listFromTo(
      this.scopedKey(key, scope),
      from,
      to
    );
    if (!Array.isArray(raw)) {
      throw new CacheSerializationError(
        `Cache list for key '${key}' did not resolve to an array`
      );
    }
    return raw.map((member) => cloneCacheJsonValue(member) as T);
  }

  /**
   * Atomically allocates the next list index and appends `value` with that
   * `index`. Requires a driver that implements `listPushIndexed`.
   */
  async listPushIndexed(
    listKey: string,
    counterKey: string,
    value: Record<string, unknown>,
    ttlMs?: number,
    scope?: CacheScopeSpec | null
  ): Promise<number> {
    const driver = this.requireDriver("listPushIndexed");
    if (typeof driver.listPushIndexed !== "function") {
      throw new CacheBindingError(
        "Bound cache driver does not implement listPushIndexed"
      );
    }
    const safe = cloneCacheJsonValue(value);
    if (safe === null || Array.isArray(safe) || typeof safe !== "object") {
      throw new CacheValidationError(
        "listPushIndexed value must be a JSON-safe object"
      );
    }
    return driver.listPushIndexed(
      this.scopedKey(listKey, scope),
      this.scopedKey(counterKey, scope),
      safe as Record<string, unknown>,
      ttlMs === undefined ? undefined : this.resolveTtl(ttlMs)
    );
  }

  /** Snapshot of hit/miss/eviction counters for this service instance. */
  stats(): CacheStats {
    const memory = this.memoryDriver;
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: memory ? memory.evictions : 0,
      size: memory ? memory.size : undefined,
    };
  }
}

function isPlainJsonValue(value: unknown): boolean {
  try {
    cloneCacheJsonValue(value);
    return true;
  } catch {
    return false;
  }
}

