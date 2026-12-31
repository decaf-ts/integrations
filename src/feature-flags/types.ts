/**
 * @module integrations/feature-flags/types
 * @summary Shared feature-flag contracts, options, access types, and runtime events.
 * @description Framework-agnostic TypeScript types consumed by decorators,
 * providers, services, runtimes, and UI integrations. Runtime events are plain
 * JSON-serializable objects with no framework or vendor dependencies.
 */

/** How multiple feature keys in one rule are combined. */
export type FeatureFlagMatchMode = "any" | "all";

/** The kind of subject a feature-flag access rule applies to. */
export type FeatureFlagAccessSubjectType =
  | "user"
  | "account"
  | "namespace"
  | "model"
  | "route"
  | "ui";

/** A feature rule: the feature keys to evaluate and how to combine them. */
export interface FeatureFlagRule {
  /** Feature keys that participate in the rule. */
  features: string[];
  /** Whether `any` or `all` features must be enabled. Defaults to `any`. */
  match?: FeatureFlagMatchMode;
}

/** Rich feature-flag definition with rollout and targeting metadata. */
export interface FeatureFlagConfig {
  /** Whether the flag is enabled. */
  enabled?: boolean;
  /** Human-readable description of the flag. */
  description?: string;
  /** Arbitrary flag metadata (owners, rollout details, UI hints, ...). */
  metadata?: Record<string, unknown>;
  /** Optional logical scope that groups related flags. */
  scope?: string;
  /** Optional subject keys eligible for the flag. */
  targets?: string[];
  /** Additional provider-specific properties. */
  [key: string]: unknown;
}

/** A feature flag value: either a simple boolean or a rich configuration. */
export type FeatureFlagValue = boolean | FeatureFlagConfig;

/** A map of feature names to their configured values. */
export type FeatureFlagRegistry = Record<string, FeatureFlagValue>;

/**
 * UI gate mode for the target-aware `@featureFlag` decorator.
 *
 * The emitted gate `kind` is the UI effect selector. Contract 6.5 is
 * render-only: every feature-flag emitter (including `"hide"`, which is kept
 * only as a deprecated compatibility alias) produces a render gate (`"show"`)
 * that omits the target when the predicate is false. DOM-level hide gates are
 * owned by `ui-decorators` (`hideOn`/`hidden`/`hideFor`), not by feature flags.
 */
export type FeatureFlagUiMode =
  | boolean
  | "class"
  | "fields"
  | "both"
  | "render"
  | "hide"
  | "none";
/** Route gate mode for the target-aware `@featureFlag` decorator. */
export type FeatureFlagRouteMode =
  | boolean
  | "bootstrap"
  | "request"
  | "none";

/** Options accepted by `@featureFlag`, `@featureRoute`, and related decorators. */
export interface FeatureFlagOptions {
  /** Whether `any` or `all` features must be enabled. */
  match?: FeatureFlagMatchMode;
  /** Value returned when the feature cannot be evaluated. */
  defaultValue?: boolean;
  /** UI rendering gate behavior. */
  ui?: FeatureFlagUiMode;
  /** Route gate behavior. */
  routes?: FeatureFlagRouteMode;
  /** Phase in which a route gate is evaluated. */
  routePhase?: "bootstrap" | "request";
  /** Alias for `routePhase` used by `featureRoute` overrides. */
  phase?: "bootstrap" | "request";
  /** Whether the decorator gates service boot. */
  service?: boolean;
  /** HTTP status used when access is hidden. */
  hideAs?: 403 | 404;
  /** Operations gated on a repository or model target. */
  operations?: string[];
  /** Where the feature gate metadata was declared. */
  source?: "model" | "controller" | "method" | "repository";
}

/** Alias of {@link FeatureFlagOptions} for rule-style decorator usage. */
export type FeatureFlagRuleOptions = FeatureFlagOptions;

/** Environment shape containing a feature-flag registry. */
export interface FeatureFlagEnvironmentShape {
  /** Feature flags supplied by the environment. */
  featureFlag?: FeatureFlagRegistry;
}

/** Identifies the subject an access rule applies to. */
export interface FeatureFlagAccessSubject {
  /** Kind of subject (user, account, namespace, model, route, UI). */
  subjectType: FeatureFlagAccessSubjectType;
  /** Stable identifier of the subject. */
  subjectKey: string;
}

/** Input describing a single feature-flag access decision. */
export interface FeatureFlagAccessInput extends FeatureFlagAccessSubject {
  /** Feature key to evaluate. */
  featureKey: string;
  /** Explicit enabled override, when known. */
  enabled?: boolean;
  /** Optional evaluation metadata. */
  metadata?: Record<string, unknown>;
}

/** Query filter for listing feature-flag access records. */
export interface FeatureFlagAccessQuery extends FeatureFlagAccessSubject {
  /** Single feature key to filter by. */
  featureKey?: string;
  /** Multiple feature keys to filter by. */
  featureKeys?: string[];
  /** Filter by enabled state. */
  enabled?: boolean;
}

/** Input passed to feature-flag readers when loading configuration. */
export interface FeatureFlagReaderInput {
  /** Environment-like source that may expose a `featureFlag` registry. */
  source?: FeatureFlagEnvironmentShape | unknown;
  /** Additional reader-specific properties. */
  [key: string]: unknown;
}

/** Configuration wrapper accepted by feature-flag reader factories. */
export interface FeatureFlagReaderConfig {
  /** Reader configuration input. */
  readerConfig?: FeatureFlagReaderInput;
}

/*
 * Frontend-safe refresh/change notification contract shared with the runtime
 * and UI consumers. Every event is a plain, JSON-serializable object with no
 * framework or vendor types.
 */

/** Reason a feature-flag snapshot was refreshed. */
export type FeatureFlagRefreshReason =
  | "initialize"
  | "manual"
  | "poll"
  | "ttl-expired"
  | "environment"
  | "context"
  | "invalidation"
  | "warm"
  | (string & {});

/** Emitted when a snapshot refresh completes. */
export interface FeatureFlagRefreshEvent {
  /** Event discriminator. */
  readonly type: "refresh";
  /** Provider label associated with the refresh. */
  readonly provider?: string;
  /** Why the refresh happened. */
  readonly reason: FeatureFlagRefreshReason;
  /** Epoch timestamp (ms) of the refresh. */
  readonly refreshedAt: number;
  /** Whether the snapshot is stale. */
  readonly stale?: boolean;
}

/** Emitted when a refresh changes the set or contents of known flags. */
export interface FeatureFlagChangeEvent {
  /** Event discriminator. */
  readonly type: "change";
  /** Provider label associated with the change. */
  readonly provider?: string;
  /** Why the change happened. */
  readonly reason: FeatureFlagRefreshReason;
  /** Keys whose value changed. */
  readonly changedKeys: string[];
  /** Keys added by the refresh. */
  readonly addedKeys: string[];
  /** Keys removed by the refresh. */
  readonly removedKeys: string[];
  /** Epoch timestamp (ms) of the refresh. */
  readonly refreshedAt: number;
}

/** Emitted when a refresh or provider operation fails. */
export interface FeatureFlagErrorEvent {
  /** Event discriminator. */
  readonly type: "error";
  /** Provider label associated with the error. */
  readonly provider?: string;
  /** Refresh reason active when the error occurred. */
  readonly reason?: FeatureFlagRefreshReason;
  /** Serializable error message. */
  readonly error: string;
  /** Epoch timestamp (ms) when the error was observed. */
  readonly refreshedAt: number;
}

/** Union of all runtime events emitted by feature-flag runtimes and schedulers. */
export type FeatureFlagRuntimeEvent =
  | FeatureFlagRefreshEvent
  | FeatureFlagChangeEvent
  | FeatureFlagErrorEvent;

/** Listener invoked for each runtime event. */
export type FeatureFlagEventListener = (
  event: FeatureFlagRuntimeEvent
) => void;

/** Function returned by subscriptions to stop receiving events. */
export type FeatureFlagUnsubscribe = () => void;

/* Refresh/cache options shared by the engine and runtime. */
/** Refresh and caching options shared by the engine, runtime, and providers. */
export interface FeatureFlagRefreshOptions {
  /**
   * Snapshot TTL in ms. Defaults to `FEATURE_FLAG_DEFAULT_TTL_MS` (60 000).
   * `0` means explicit no-cache.
   */
  ttlMs?: number;
  /**
   * Background polling interval in ms. Defaults to
   * `FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS` (60 000).
   */
  pollIntervalMs?: number;
  /** Opt-in background polling. Defaults to `false`. */
  polling?: boolean;
}

/** Combined OpenFeature engine options and runtime refresh options. */
export type FeatureFlagEngineRuntimeOptions = import("./openfeature/types").FeatureFlagEngineOptions &
  FeatureFlagRefreshOptions;

/** Options controlling the background feature-flag refresh scheduler. */
export interface FeatureFlagRefreshSchedulerOptions {
  /** Refresh action invoked on each poll and on explicit `refresh()`. */
  refresh: () => Promise<unknown> | unknown;
  /** Poll interval in ms. Defaults to 60 000. */
  intervalMs?: number;
  /** Start polling immediately. Defaults to `false`. */
  autoStart?: boolean;
  /** Run one refresh on `start()` in addition to scheduling the interval. */
  immediate?: boolean;
  /** Optional snapshot reader used to compute change notifications. */
  snapshot?: () => Promise<unknown> | unknown;
  /** Provider label attached to emitted events. */
  provider?: string;
  /** Poll reason attached to emitted events. Defaults to `"poll"`. */
  reason?: FeatureFlagRefreshReason;
  /** Optional listener for scheduler lifecycle events. */
  onEvent?: FeatureFlagEventListener;
  /** Optional listener for refresh errors. */
  onError?: (error: unknown) => void;
}
