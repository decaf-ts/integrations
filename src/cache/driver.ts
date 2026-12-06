// In-memory cache driver for the reusable cache service (P2-07). It implements
// the full provider-agnostic {@link CacheDriver} contract with bounded entry
// count, per-entry TTL, counters, and list primitives. Hosts swap it for a
// Mastra server cache via `@decaf-ts/as-graph/mastra`; an unbound production
// provider fails closed in the service.

import { CacheValidationError } from "./errors";
import {
  CACHE_DEFAULT_MAX_ENTRIES,
  CACHE_DEFAULT_TTL_MS,
  type CacheDriver,
} from "./types";

interface CacheCell {
  value: unknown;
  expiresAt?: number;
}

export interface InMemoryCacheDriverOptions {
  /** Maximum number of entries. Defaults to 1000. */
  maxEntries?: number;
  /** Default entry lifetime in milliseconds. Defaults to 5 minutes. */
  defaultTtlMs?: number;
}

/**
 * A bounded, TTL-aware in-memory cache driver. It is the offline baseline for
 * the cache service and a fully functional driver for single-process hosts.
 */
export class InMemoryCacheDriver implements CacheDriver {
  private readonly cells = new Map<string, CacheCell>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private evictionCount = 0;

  constructor(options: InMemoryCacheDriverOptions = {}) {
    const maxEntries = options.maxEntries ?? CACHE_DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new CacheValidationError(
        "InMemoryCacheDriver maxEntries must be a positive integer"
      );
    }
    const defaultTtlMs = options.defaultTtlMs ?? CACHE_DEFAULT_TTL_MS;
    if (!Number.isInteger(defaultTtlMs) || defaultTtlMs < 0) {
      throw new CacheValidationError(
        "InMemoryCacheDriver defaultTtlMs must be a non-negative integer"
      );
    }
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
  }

  /** Number of live entries (expired cells are not counted). */
  get size(): number {
    this.sweep();
    return this.cells.size;
  }

  /** Number of entries evicted for exceeding `maxEntries` since creation. */
  get evictions(): number {
    return this.evictionCount;
  }

  private ttlOf(ttlMs?: number): number {
    if (ttlMs === undefined) return this.defaultTtlMs;
    if (!Number.isInteger(ttlMs) || ttlMs < 0) {
      throw new CacheValidationError(
        "Cache TTL must be a non-negative integer of milliseconds"
      );
    }
    return ttlMs;
  }

  private expiresAtOf(ttlMs?: number): number | undefined {
    const ttl = this.ttlOf(ttlMs);
    return ttl === 0 ? undefined : Date.now() + ttl;
  }

  private isExpired(cell: CacheCell): boolean {
    return cell.expiresAt !== undefined && cell.expiresAt <= Date.now();
  }

  private sweep(): void {
    for (const [key, cell] of this.cells) {
      if (this.isExpired(cell)) this.cells.delete(key);
    }
  }

  private touch(key: string): CacheCell | undefined {
    const cell = this.cells.get(key);
    if (!cell) return undefined;
    if (this.isExpired(cell)) {
      this.cells.delete(key);
      return undefined;
    }
    // Refresh recency for LRU eviction.
    this.cells.delete(key);
    this.cells.set(key, cell);
    return cell;
  }

  private write(key: string, value: unknown, ttlMs?: number): void {
    const expiresAt = this.expiresAtOf(ttlMs);
    this.cells.delete(key);
    this.cells.set(
      key,
      expiresAt === undefined ? { value } : { value, expiresAt }
    );
    this.evictIfNeeded();
  }

  private evictIfNeeded(): void {
    while (this.cells.size > this.maxEntries) {
      const oldest = this.cells.keys().next();
      if (oldest.done) break;
      this.cells.delete(oldest.value);
      this.evictionCount += 1;
    }
  }

  private readNumber(key: string): number {
    const cell = this.touch(key);
    if (!cell) return 0;
    return typeof cell.value === "number" && Number.isFinite(cell.value)
      ? cell.value
      : 0;
  }

  private readList(key: string): unknown[] {
    const cell = this.touch(key);
    return cell && Array.isArray(cell.value) ? cell.value : [];
  }

  async get(key: string): Promise<unknown> {
    return this.touch(key)?.value;
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    this.write(key, value, ttlMs);
  }

  async delete(key: string): Promise<void> {
    this.cells.delete(key);
  }

  async clear(): Promise<void> {
    this.cells.clear();
  }

  async increment(key: string): Promise<number> {
    const next = this.readNumber(key) + 1;
    this.write(key, next);
    return next;
  }

  async listLength(key: string): Promise<number> {
    return this.readList(key).length;
  }

  async listPush(key: string, value: unknown): Promise<void> {
    const list = this.readList(key);
    list.push(value);
    this.write(key, list);
  }

  async listFromTo(
    key: string,
    from: number,
    to?: number
  ): Promise<unknown[]> {
    const list = this.readList(key);
    const start = Number.isInteger(from) && from >= 0 ? from : 0;
    const end =
      to === undefined || !Number.isInteger(to) || to < 0
        ? list.length
        : to;
    if (end <= start) return [];
    return list.slice(start, end);
  }

  async listPushIndexed(
    listKey: string,
    counterKey: string,
    value: Record<string, unknown>,
    ttlMs?: number
  ): Promise<number> {
    const index = this.readNumber(counterKey);
    this.write(counterKey, index + 1, ttlMs);
    const list = this.readList(listKey);
    list.push({ ...value, index });
    this.write(listKey, list, ttlMs);
    return index;
  }
}

/** Creates an {@link InMemoryCacheDriver}. */
export function createInMemoryCacheDriver(
  options: InMemoryCacheDriverOptions = {}
): InMemoryCacheDriver {
  return new InMemoryCacheDriver(options);
}

/** Structural type guard for an injected cache driver. */
export function isCacheDriver(value: unknown): value is CacheDriver {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.get === "function" &&
    typeof candidate.set === "function" &&
    typeof candidate.delete === "function" &&
    typeof candidate.clear === "function"
  );
}
