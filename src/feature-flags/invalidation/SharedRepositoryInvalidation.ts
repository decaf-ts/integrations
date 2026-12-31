/**
 * @module integrations/feature-flags/invalidation/SharedRepositoryInvalidation
 * @summary Polling invalidation adapter over a shared repository fingerprint or snapshot.
 */
import {
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
} from "../constants";
import type {
  FeatureFlagInvalidationAdapter,
  FeatureFlagInvalidationEvent,
  FeatureFlagInvalidationListener,
  FeatureFlagInvalidationUnsubscribe,
} from "./types";

/** Shared source consulted to detect changes across instances. */
export interface SharedRepositoryInvalidationSource {
  /** Returns a shared revision identifier, when available. */
  revision?():
    | string
    | number
    | null
    | undefined
    | Promise<string | number | null | undefined>;
  /** Returns a shared fingerprint value, when available. */
  fingerprint?():
    | string
    | number
    | null
    | undefined
    | Promise<string | number | null | undefined>;
  /** Returns the current snapshot object, when available. */
  snapshot?(): unknown | Promise<unknown>;
  /** Resolves the current feature-flag registry, when available. */
  resolveFeatureFlags?(): unknown | Promise<unknown>;
}

/** A source object or a function returning a snapshot. */
export type SharedRepositoryInvalidationSourceLike =
  | SharedRepositoryInvalidationSource
  | (() => unknown | Promise<unknown>);

/** Options for the shared-repository invalidation adapter. */
export interface SharedRepositoryInvalidationOptions {
  /** Polling interval in ms, bounded by `ttlMs` when positive. */
  intervalMs?: number;
  /** Snapshot TTL in ms used to bound the polling interval. */
  ttlMs?: number;
  /** Provider label associated with invalidations. */
  provider?: string;
  /** Origin label attached to emitted events. */
  origin?: string;
  /** Listener invoked when a change is detected. */
  onInvalidate?: FeatureFlagInvalidationListener;
  /** Listener invoked when a poll fails. */
  onError?: (error: unknown) => void;
}

interface RepositoryState {
  fingerprint: string;
  record?: Record<string, unknown>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => typeof record[key] !== "undefined")
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function changedKeys(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
): string[] | undefined {
  if (!previous || !next) return undefined;
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (
      stableStringify(previous[key]) !== stableStringify(next[key]) ||
      Object.prototype.hasOwnProperty.call(previous, key) !==
        Object.prototype.hasOwnProperty.call(next, key)
    ) {
      changed.push(key);
    }
  }
  changed.sort();
  return changed;
}

/**
 * Baseline multi-instance invalidation over a shared repository or shared
 * revision source.
 *
 * Each instance polls the shared source on an interval bounded by
 * `min(intervalMs, ttlMs)` (defaults 60 000 ms), so sibling instances observe
 * changes within that configured bound without requiring Redis. When no
 * shared revision exists, per-instance TTL expiry remains the hard upper
 * bound on staleness.
 */
export class SharedRepositoryInvalidation
  implements FeatureFlagInvalidationAdapter
{
  /** Adapter name reported in invalidation events. */
  readonly name = "shared-repository";
  private readonly source: SharedRepositoryInvalidationSource;
  private readonly intervalMs: number;
  private readonly provider?: string;
  private readonly origin?: string;
  private readonly onInvalidate?: FeatureFlagInvalidationListener;
  private readonly onError?: (error: unknown) => void;
  private readonly listeners = new Set<FeatureFlagInvalidationListener>();
  private timer?: ReturnType<typeof setInterval>;
  private runningValue = false;
  private baseline?: RepositoryState;
  private inFlight?: Promise<boolean>;
  private lastInvalidatedAt?: number;
  private lastCheckedAtValue?: number;

  /**
   * Creates a shared-repository invalidation adapter.
   *
   * @param source - Shared source object or snapshot function to poll.
   * @param options - Polling, TTL, and callback options.
   */
  constructor(
    source: SharedRepositoryInvalidationSourceLike,
    options: SharedRepositoryInvalidationOptions = {}
  ) {
    this.source =
      typeof source === "function" ? { snapshot: source } : source;
    const ttlMs =
      options.ttlMs ?? FEATURE_FLAG_DEFAULT_TTL_MS;
    const requestedInterval =
      options.intervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    const bounded =
      ttlMs > 0
        ? Math.min(requestedInterval, ttlMs)
        : requestedInterval;
    this.intervalMs =
      bounded > 0
        ? bounded
        : FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    this.provider = options.provider;
    this.origin = options.origin;
    this.onInvalidate = options.onInvalidate;
    this.onError = options.onError;
  }

  /** Effective polling interval in milliseconds. */
  get interval(): number {
    return this.intervalMs;
  }

  /** Whether polling is currently active. */
  get running(): boolean {
    return this.runningValue;
  }

  /** Epoch timestamp (ms) of the last emitted invalidation. */
  get lastInvalidationAt(): number | undefined {
    return this.lastInvalidatedAt;
  }

  /** Epoch timestamp (ms) of the last completed source check. */
  get lastCheckedAt(): number | undefined {
    return this.lastCheckedAtValue;
  }

  /**
   * Subscribes to invalidation events.
   *
   * @param listener - Listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: FeatureFlagInvalidationListener): FeatureFlagInvalidationUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async readState(): Promise<RepositoryState> {
    const source = this.source;
    if (typeof source.fingerprint === "function") {
      const value = await source.fingerprint();
      return { fingerprint: `fingerprint:${String(value)}` };
    }
    if (typeof source.revision === "function") {
      const value = await source.revision();
      return { fingerprint: `revision:${String(value)}` };
    }
    if (typeof source.snapshot === "function") {
      const value = await source.snapshot();
      return {
        fingerprint: `snapshot:${stableStringify(value)}`,
        record: asRecord(value),
      };
    }
    if (typeof source.resolveFeatureFlags === "function") {
      const value = await source.resolveFeatureFlags();
      return {
        fingerprint: `registry:${stableStringify(value)}`,
        record: asRecord(value),
      };
    }
    throw new Error(
      "SharedRepositoryInvalidation source must expose revision(), fingerprint(), snapshot(), or resolveFeatureFlags()"
    );
  }

  private emit(state: RepositoryState): void {
    const at = Date.now();
    this.lastInvalidatedAt = at;
    const event: FeatureFlagInvalidationEvent = {
      source: this.name,
      reason: "invalidation",
      at,
      keys: changedKeys(this.baseline?.record, state.record),
      origin: this.origin,
    };
    this.onInvalidate?.(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break invalidation polling.
      }
    }
  }

  /**
   * Captures the baseline state and starts periodic polling. Source errors
   * during baseline capture are reported through `onError` and polling still
   * starts with a deferred baseline.
   */
  async start(): Promise<void> {
    if (this.runningValue) return;
    this.runningValue = true;
    try {
      this.baseline = await this.readState();
      this.lastCheckedAtValue = Date.now();
    } catch (error) {
      this.baseline = undefined;
      this.onError?.(error);
    }
    if (!this.runningValue) return;
    this.timer = setInterval(() => {
      void this.check().catch((error) => this.onError?.(error));
    }, this.intervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Stops periodic polling. */
  async stop(): Promise<void> {
    this.runningValue = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Performs one shared-source check. Concurrent checks share one in-flight
   * read.
   *
   * @returns `true` when the fingerprint changed and an invalidation event was
   * emitted; `false` otherwise (including source errors).
   */
  check(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    const run: Promise<boolean> = this.checkOnce().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async checkOnce(): Promise<boolean> {
    let state: RepositoryState;
    try {
      state = await this.readState();
      this.lastCheckedAtValue = Date.now();
    } catch (error) {
      this.onError?.(error);
      return false;
    }
    if (!this.baseline) {
      this.baseline = state;
      return false;
    }
    if (this.baseline.fingerprint === state.fingerprint) return false;
    this.emit(state);
    this.baseline = state;
    return true;
  }
}
