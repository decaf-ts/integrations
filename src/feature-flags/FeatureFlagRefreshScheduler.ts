/**
 * @module integrations/feature-flags/FeatureFlagRefreshScheduler
 * @summary Opt-in polling and snapshot-diff scheduler for feature-flag refreshes.
 */
import { FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS } from "./constants";
import { sanitizeFeatureFlagError } from "./utils";
import type {
  FeatureFlagChangeEvent,
  FeatureFlagErrorEvent,
  FeatureFlagEventListener,
  FeatureFlagRefreshEvent,
  FeatureFlagRefreshReason,
  FeatureFlagRefreshSchedulerOptions,
  FeatureFlagRuntimeEvent,
  FeatureFlagUnsubscribe,
} from "./types";

/** Difference between two feature-flag snapshots, sorted by key. */
export interface FeatureFlagSnapshotDiff {
  /** Keys whose effective value changed. */
  changedKeys: string[];
  /** Keys present only in the newer snapshot. */
  addedKeys: string[];
  /** Keys present only in the older snapshot. */
  removedKeys: string[];
  /** Whether any key was changed, added, or removed. */
  hasChanges: boolean;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()]
        .map(([key, entry]) => [String(key), stableValue(entry)] as const)
        .sort(([a], [b]) => a.localeCompare(b))
    );
  }
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce((acc, key) => {
        const entry = (value as Record<string, unknown>)[key];
        if (typeof entry !== "undefined") acc[key] = stableValue(entry);
        return acc;
      }, {} as Record<string, unknown>);
  }
  return value;
}

/**
 * Normalizes a snapshot value (Map or plain object) into a plain record.
 * Non-object values and arrays yield an empty record.
 *
 * @param value - Snapshot to normalize.
 * @returns A plain key/value record.
 */
export function snapshotRecord(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (value instanceof Map) {
    return Object.fromEntries(value.entries());
  }
  if (typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function snapshotValue(
  record: Record<string, unknown>,
  key: string
): unknown {
  return stableValue(record[key]);
}

/**
 * Diffs two feature-flag snapshots by key.
 *
 * Compares the effective value of each key (or the raw entry for
 * registry-shaped snapshots) so refresh consumers can emit a compact change
 * notification. Plain, frontend-safe output.
 *
 * @param previous - Snapshot before the refresh.
 * @param next - Snapshot after the refresh.
 * @returns Sorted changed, added, and removed keys plus a change flag.
 */
export function diffFeatureFlagSnapshots(
  previous: unknown,
  next: unknown
): FeatureFlagSnapshotDiff {
  const before = snapshotRecord(previous);
  const after = snapshotRecord(next);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changedKeys: string[] = [];
  const addedKeys: string[] = [];
  const removedKeys: string[] = [];
  for (const key of keys) {
    const had = Object.prototype.hasOwnProperty.call(before, key);
    const has = Object.prototype.hasOwnProperty.call(after, key);
    if (!had && has) {
      addedKeys.push(key);
      continue;
    }
    if (had && !has) {
      removedKeys.push(key);
      continue;
    }
    if (
      JSON.stringify(snapshotValue(before, key)) !==
      JSON.stringify(snapshotValue(after, key))
    ) {
      changedKeys.push(key);
    }
  }
  changedKeys.sort();
  addedKeys.sort();
  removedKeys.sort();
  return {
    changedKeys,
    addedKeys,
    removedKeys,
    hasChanges:
      changedKeys.length > 0 || addedKeys.length > 0 || removedKeys.length > 0,
  };
}

/**
 * Opt-in polling refresh scheduler for feature-flag snapshots.
 *
 * Runs a refresh callback on an interval and via explicit `refresh()`.
 * Concurrent triggers share one in-flight run so a snapshot is never built
 * twice at once; timers are unref'd so they never hold the process open.
 * Failures are reported through events and `onError`; the timer swallows
 * rejections so a failing provider never kills the loop.
 */
export class FeatureFlagRefreshScheduler {
  private readonly intervalMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private running = false;
  private readonly listeners = new Set<FeatureFlagEventListener>();
  private previousSnapshot: unknown;
  private lastRefreshAtValue?: number;
  private lastErrorValue?: unknown;

  /**
   * Creates a scheduler for the given refresh options. Starts polling
   * immediately when `options.autoStart` is set.
   *
   * @param options - Refresh callback, interval, and event hooks.
   */
  constructor(
    private readonly options: FeatureFlagRefreshSchedulerOptions
  ) {
    const configured = options.intervalMs;
    this.intervalMs =
      typeof configured === "number" && configured > 0
        ? configured
        : FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    if (options.autoStart) this.start();
  }

  /** Effective polling interval in milliseconds. */
  get interval(): number {
    return this.intervalMs;
  }

  /** Whether periodic polling is currently active. */
  get isRunning(): boolean {
    return this.running;
  }

  /** Epoch timestamp (ms) of the last successful refresh. */
  get lastRefreshAt(): number | undefined {
    return this.lastRefreshAtValue;
  }

  /** Last refresh error, or `undefined` after a successful refresh. */
  get lastError(): unknown {
    return this.lastErrorValue;
  }

  /**
   * Subscribes to scheduler lifecycle events.
   *
   * @param listener - Event listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: FeatureFlagRuntimeEvent): void {
    if (this.options.onEvent) {
      try {
        this.options.onEvent(event);
      } catch {
        // Observability handlers must never break refresh scheduling.
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break refresh scheduling.
      }
    }
  }

  private reason(fallback: FeatureFlagRefreshReason): FeatureFlagRefreshReason {
    return this.options.reason ?? fallback;
  }

  private async runRefresh(reason: FeatureFlagRefreshReason): Promise<void> {
    try {
      await this.options.refresh();
      const now = Date.now();
      this.lastRefreshAtValue = now;
      this.lastErrorValue = undefined;
      const refreshEvent: FeatureFlagRefreshEvent = {
        type: "refresh",
        provider: this.options.provider,
        reason,
        refreshedAt: now,
      };
      this.emit(refreshEvent);
      if (this.options.snapshot) {
        const next = await this.options.snapshot();
        const hadBaseline = typeof this.previousSnapshot !== "undefined";
        if (hadBaseline) {
          const diff = diffFeatureFlagSnapshots(this.previousSnapshot, next);
          if (diff.hasChanges) {
            const changeEvent: FeatureFlagChangeEvent = {
              type: "change",
              provider: this.options.provider,
              reason,
              changedKeys: diff.changedKeys,
              addedKeys: diff.addedKeys,
              removedKeys: diff.removedKeys,
              refreshedAt: now,
            };
            this.emit(changeEvent);
          }
        }
        this.previousSnapshot = next;
      }
    } catch (error) {
      const now = Date.now();
      this.lastErrorValue = error;
      const errorEvent: FeatureFlagErrorEvent = {
        type: "error",
        provider: this.options.provider,
        reason,
        error: sanitizeFeatureFlagError(error),
        refreshedAt: now,
      };
      this.emit(errorEvent);
      this.options.onError?.(error);
      throw error;
    }
  }

  /**
   * Runs one refresh, deduplicating concurrent triggers. When the configured
   * snapshot reader is present, emits a `change` event if keys differ from the
   * previous snapshot.
   *
   * @param reason - Reason label for emitted events.
   * @returns A promise that settles when the refresh completes.
   */
  refresh(reason?: FeatureFlagRefreshReason): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const effectiveReason = reason ?? this.reason("manual");
    const run: Promise<void> = this.runRefresh(effectiveReason).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  /**
   * Starts periodic polling, optionally running an immediate initialization
   * refresh. Safe to call repeatedly.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.refresh(this.reason("poll")).catch(() => {
        // Errors are surfaced through events/onError; keep the loop alive.
      });
    }, this.intervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
    if (this.options.immediate) {
      void this.refresh(this.reason("initialize")).catch(() => {
        // Errors are surfaced through events/onError.
      });
    }
  }

  /** Stops periodic polling. Does not cancel an in-flight refresh. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.running = false;
  }

  /** Stops polling and removes all event subscribers. */
  close(): void {
    this.stop();
    this.listeners.clear();
  }
}
