/**
 * @module integrations/feature-flags/invalidation/types
 * @summary Structural contracts for feature-flag cache invalidation adapters.
 */
/** Notification that one or more cached feature flags should be refreshed. */
export interface FeatureFlagInvalidationEvent {
  /** Source identifier of the invalidation. */
  readonly source: string;
  /** Human-readable reason for the invalidation. */
  readonly reason: string;
  /** Epoch timestamp (ms) when the invalidation was issued. */
  readonly at: number;
  /** Specific flag keys to invalidate; all keys when omitted. */
  readonly keys?: string[];
  /** Originating node/instance identifier, when known. */
  readonly origin?: string;
}

/** Listener invoked for each invalidation event. */
export type FeatureFlagInvalidationListener = (
  event: FeatureFlagInvalidationEvent
) => void;

/** Function returned by subscriptions to stop receiving invalidation events. */
export type FeatureFlagInvalidationUnsubscribe = () => void;

/**
 * Structural invalidation adapter contract shared by the shared-repository
 * polling baseline, the optional Redis pub/sub adapter, and runtime wiring.
 * Adapters only coordinate refresh; they never carry flag values.
 */
export interface FeatureFlagInvalidationAdapter {
  /** Name identifying the adapter implementation. */
  readonly name: string;
  /** Whether the adapter is currently running. */
  readonly running?: boolean;
  /** Epoch timestamp (ms) of the most recent invalidation. */
  readonly lastInvalidationAt?: number;
  /** Starts the adapter, opening any underlying transport. */
  start?(): void | Promise<void>;
  /** Stops the adapter and releases its transport. */
  stop?(): void | Promise<void>;
  /** Subscribes to invalidation notifications. */
  subscribe?(
    listener: FeatureFlagInvalidationListener
  ): FeatureFlagInvalidationUnsubscribe;
  /** Publishes an invalidation for the given keys (or all keys). */
  publish?(keys?: string[]): void | Promise<void>;
}
