/**
 * @module integrations/feature-flags/engine/FeatureFlagEngine
 * @summary OpenFeature-compatible snapshot engine with TTL, polling, and runtime events.
 */
import {
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
} from "../constants";
import { FeatureFlagEnvironment } from "../environment";
import type {
  EvaluationContext,
  FeatureFlagClient,
  FeatureFlagProvider,
  FlagEvaluationDetails,
  Hook,
  JsonValue,
  ProviderEvent,
  ProviderEventHandler,
  ProviderStatus,
  ResolutionDetails,
} from "../openfeature/types";
import { ProviderEvents } from "../openfeature/types";
import { elapsedMs, featureFlagMetrics, nowMs } from "../metrics";
import {
  FeatureFlagRefreshScheduler,
  diffFeatureFlagSnapshots,
  snapshotRecord,
} from "../FeatureFlagRefreshScheduler";
import { EnvironmentFeatureFlagProvider } from "../providers/EnvironmentFeatureFlagProvider";
import { NoopProvider } from "../providers/NoopProvider";
import { failureDetails } from "../providers/support";
import type {
  FeatureFlagChangeEvent,
  FeatureFlagEngineRuntimeOptions,
  FeatureFlagErrorEvent,
  FeatureFlagEventListener,
  FeatureFlagRefreshEvent,
  FeatureFlagRefreshReason,
  FeatureFlagUnsubscribe,
} from "../types";
import {
  featureFlagValueToBoolean,
  normalizeFeatureName,
  readRawFeatureRegistry,
  sanitizeFeatureFlagError,
} from "../utils";

type ContextSnapshot = Map<string, ResolutionDetails<unknown>>;
type ProviderWithRaw = FeatureFlagProvider & {
  resolveEvaluation?(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
  resolveSync?(key: string): ResolutionDetails<unknown> | undefined;
};

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce((acc, key) => {
        acc[key] = stableValue((value as Record<string, unknown>)[key]);
        return acc;
      }, {} as Record<string, unknown>);
  }
  return value;
}

function contextKey(context: EvaluationContext): string {
  return JSON.stringify(stableValue(context ?? {}));
}

function errorDetails<T>(
  defaultValue: T,
  errorCode: ResolutionDetails<T>["errorCode"]
): FlagEvaluationDetails<T> {
  return {
    flagKey: "",
    value: defaultValue,
    reason: "ERROR",
    errorCode,
    flagMetadata: {},
  };
}

/**
 * @summary Decaf OpenFeature-compatible client.
 * @description All getters are synchronous and read a warmed snapshot; they
 * never throw. A missing snapshot/key returns the caller default with
 * `PROVIDER_NOT_READY` / `FLAG_NOT_FOUND`. `refresh` builds a new map and swaps
 * it atomically, so a concurrent synchronous read never observes a half-built
 * snapshot.
 */
export class FeatureFlagEngine implements FeatureFlagClient {
  private provider: FeatureFlagProvider = new NoopProvider();
  private context: EvaluationContext = {};
  private status: ProviderStatus = "NOT_READY";
  private snapshots = new Map<string, ContextSnapshot>();
  private keys = new Set<string>();
  private hooks: Hook[] = [];
  private handlers = new Map<ProviderEvent, Set<ProviderEventHandler>>();
  private allKeys = new Set<string>();
  private refreshInFlight = new Map<string, Promise<void>>();
  private snapshotRefreshedAt = new Map<string, number>();
  private listeners = new Set<FeatureFlagEventListener>();
  private scheduler?: FeatureFlagRefreshScheduler;
  private readonly ttlMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollingEnabled: boolean;
  private lastRefreshAtValue?: number;
  private lastRefreshErrorValue?: unknown;

  /**
   * Creates an engine. Call {@link initialize} (or use {@link withEnvironment})
   * before reading flags synchronously.
   *
   * @param options - Provider, registered keys, domain, TTL, and polling options.
   */
  constructor(
    private readonly options: FeatureFlagEngineRuntimeOptions = {}
  ) {
    for (const key of options.keys ?? []) {
      this.keys.add(key);
      this.allKeys.add(key);
    }
    this.ttlMs = options.ttlMs ?? FEATURE_FLAG_DEFAULT_TTL_MS;
    this.pollIntervalMs =
      options.pollIntervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    this.pollingEnabled = options.polling ?? false;
  }

  /** Provider metadata with the engine's evaluation domain. */
  get metadata(): { domain: string } {
    return { domain: this.options.domain ?? "default" };
  }

  /** Current provider lifecycle status. */
  get providerStatus(): ProviderStatus {
    return this.status;
  }

  /** Configured snapshot TTL in milliseconds. */
  get ttl(): number {
    return this.ttlMs;
  }

  /** Configured background polling interval in milliseconds. */
  get pollInterval(): number {
    return this.pollIntervalMs;
  }

  /** Epoch timestamp (ms) of the most recent refresh attempt. */
  get lastRefreshAt(): number | undefined {
    return this.lastRefreshAtValue;
  }

  /** Last refresh error, cleared after a fully successful refresh. */
  get lastError(): unknown {
    return this.lastRefreshErrorValue;
  }

  /** Whether background polling is currently running. */
  get isPolling(): boolean {
    return !!this.scheduler?.isRunning;
  }

  /** The current runtime evaluation context. */
  get currentContext(): EvaluationContext {
    return this.context;
  }

  /**
   * Builds a ready, synchronously warmed engine backed by the environment
   * feature-flag registry.
   *
   * @param extraKeys - Additional keys to evaluate from the environment provider.
   * @returns A `READY` engine pre-populated with the environment snapshot.
   */
  static withEnvironment(extraKeys: string[] = []): FeatureFlagEngine {
    const provider = new EnvironmentFeatureFlagProvider();
    const registry = readRawFeatureRegistry(
      FeatureFlagEnvironment.featureFlag
    );
    const keys = new Set<string>([...Object.keys(registry), ...extraKeys]);
    const engine = new FeatureFlagEngine({
      provider,
      keys: [...keys],
    });
    const snapshot: ContextSnapshot = new Map();
    for (const [key, value] of Object.entries(registry)) {
      snapshot.set(key, { value, reason: "STATIC" });
      const alias = normalizeFeatureName(key);
      if (alias !== key && !snapshot.has(alias)) {
        snapshot.set(alias, { value, reason: "STATIC" });
      }
    }
    for (const key of extraKeys) {
      if (snapshot.has(key)) continue;
      const details = provider.resolveSync(key);
      if (details) snapshot.set(key, details);
    }
    engine.snapshots.set(contextKey({}), snapshot);
    engine.snapshotRefreshedAt.set(contextKey({}), Date.now());
    engine.status = "READY";
    return engine;
  }

  /**
   * Registers additional flag keys to evaluate on subsequent refreshes. When
   * the current provider has a synchronous resolver, new keys are resolved
   * into the current snapshot immediately.
   *
   * @param keys - Flag keys to register.
   */
  register(...keys: string[]): void {
    const provider = this.provider as ProviderWithRaw;
    const snapshot = this.snapshots.get(contextKey(this.context));
    for (const key of keys) {
      const isNew = !this.keys.has(key);
      this.keys.add(key);
      this.allKeys.add(key);
      if (isNew && snapshot && provider.resolveSync) {
        const details = provider.resolveSync(key);
        if (details) snapshot.set(key, details);
      }
    }
  }

  /** Returns every flag key registered with this engine. */
  registeredKeys(): string[] {
    return [...this.allKeys];
  }

  /**
   * Adds OpenFeature-style hooks to the engine.
   *
   * @param hooks - Hooks to append.
   */
  addHooks(...hooks: Hook[]): void {
    this.hooks.push(...hooks);
  }

  /**
   * Registers a provider lifecycle event handler.
   *
   * @param event - Provider event name.
   * @param handler - Handler to invoke when the event fires.
   */
  addHandler(event: ProviderEvent, handler: ProviderEventHandler): void {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
  }

  /**
   * Removes a previously registered provider lifecycle event handler.
   *
   * @param event - Provider event name.
   * @param handler - Handler to remove.
   */
  removeHandler(event: ProviderEvent, handler: ProviderEventHandler): void {
    this.handlers.get(event)?.delete(handler);
  }

  private emit(event: ProviderEvent, details?: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        handler(details);
      } catch {
        // Observability handlers must never break evaluation.
      }
    }
  }

  private emitRuntime(event: FeatureFlagRefreshEvent | FeatureFlagChangeEvent | FeatureFlagErrorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break evaluation.
      }
    }
  }

  /**
   * Subscribes to plain refresh/change/error notifications.
   *
   * @description Returns an unsubscribe function. Events are plain,
   * JSON-serializable objects safe for frontend adapters.
   * @param listener - Event listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Subscribes to refresh events only.
   *
   * @param listener - Refresh event listener.
   * @returns An unsubscribe function.
   */
  onRefresh(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    return this.subscribe((event) => {
      if (event.type === "refresh") listener(event);
    });
  }

  /**
   * Subscribes to change events only.
   *
   * @param listener - Change event listener.
   * @returns An unsubscribe function.
   */
  onChange(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    return this.subscribe((event) => {
      if (event.type === "change") listener(event);
    });
  }

  /**
   * Starts opt-in background polling. Staleness is bounded by
   * `min(intervalMs, ttl)`.
   *
   * @param intervalMs - Polling interval in milliseconds.
   */
  startPolling(intervalMs: number = this.pollIntervalMs): void {
    this.stopPolling();
    const effective =
      this.ttlMs > 0 ? Math.min(intervalMs, this.ttlMs) : intervalMs;
    this.scheduler = new FeatureFlagRefreshScheduler({
      intervalMs: effective,
      provider: this.provider.metadata?.name,
      refresh: () => this.refresh(this.context, "poll"),
    });
    this.scheduler.start();
  }

  /** Stops background polling if it is running. */
  stopPolling(): void {
    this.scheduler?.stop();
    this.scheduler = undefined;
  }

  /**
   * Installs the configured provider and warms the initial snapshot. Throws
   * when initialization fails and marks the engine `ERROR`.
   *
   * @param context - Initial evaluation context.
   * @returns This engine, ready for synchronous reads.
   */
  async initialize(context: EvaluationContext = {}): Promise<this> {
    this.context = context;
    this.provider = this.options.provider ?? new EnvironmentFeatureFlagProvider();
    if (this.provider.metadata?.name === "decaf-noop" && !this.options.provider) {
      this.provider = new EnvironmentFeatureFlagProvider();
    }
    try {
      await this.provider.initialize?.(context, this.metadata.domain);
      await this.refresh(context, "initialize");
      this.status = "READY";
      this.emit(ProviderEvents.PROVIDER_READY, {
        provider: this.provider.metadata?.name,
      });
      if (this.pollingEnabled) this.startPolling();
    } catch (error) {
      this.status = "ERROR";
      this.snapshots.clear();
      this.emit(ProviderEvents.PROVIDER_ERROR, error);
      throw error;
    }
    return this;
  }

  /**
   * Updates the evaluation context, notifies the provider, and refreshes the
   * snapshot for that context.
   *
   * @param context - New evaluation context.
   */
  async setContext(context: EvaluationContext): Promise<void> {
    const oldContext = this.context;
    this.context = context;
    try {
      await this.provider.onContextChanged?.(oldContext, context);
    } catch (error) {
      this.emit(ProviderEvents.PROVIDER_ERROR, error);
    }
    await this.refresh(context, "context");
  }

  /**
   * Warms the snapshot for a context without changing the engine's active
   * context.
   *
   * @param context - Context to warm.
   */
  async warm(context: EvaluationContext): Promise<void> {
    await this.refresh(context, "warm");
  }

  /**
   * Rebuilds the snapshot for a context, deduplicating concurrent refreshes
   * for the same context and emitting runtime events.
   *
   * @param context - Context to evaluate; defaults to the active context.
   * @param reason - Reason label for emitted events.
   * @returns A promise resolving when the snapshot has been swapped in.
   */
  refresh(
    context: EvaluationContext = this.context,
    reason: FeatureFlagRefreshReason = "manual"
  ): Promise<void> {
    const key = contextKey(context);
    const existing = this.refreshInFlight.get(key);
    if (existing) return existing;
    const run: Promise<void> = this.performRefresh(context, reason).finally(() => {
      if (this.refreshInFlight.get(key) === run) {
        this.refreshInFlight.delete(key);
      }
    });
    this.refreshInFlight.set(key, run);
    return run;
  }

  private async performRefresh(
    context: EvaluationContext,
    reason: FeatureFlagRefreshReason
  ): Promise<void> {
    const key = contextKey(context);
    const previous = this.snapshots.get(key);
    const next: ContextSnapshot = new Map();
    let firstError: unknown;
    const provider = this.provider as ProviderWithRaw;
    for (const keyToResolve of this.keys) {
      try {
        const details =
          typeof provider.resolveEvaluation === "function"
            ? await provider.resolveEvaluation(keyToResolve, context)
            : await provider.resolveBooleanEvaluation(
                keyToResolve,
                false,
                context
              );
        next.set(keyToResolve, details);
      } catch (error) {
        if (typeof firstError === "undefined") firstError = error;
        next.set(keyToResolve, failureDetails(undefined, error));
      }
    }
    this.snapshots.set(key, next);
    const now = Date.now();
    this.snapshotRefreshedAt.set(key, now);
    this.lastRefreshAtValue = now;
    const providerName = this.provider.metadata?.name;
    if (typeof firstError === "undefined") {
      this.lastRefreshErrorValue = undefined;
    } else {
      this.lastRefreshErrorValue = firstError;
      this.emit(ProviderEvents.PROVIDER_ERROR, firstError);
    }
    this.emitRuntime({
      type: "refresh",
      provider: providerName,
      reason,
      refreshedAt: now,
      stale: typeof firstError !== "undefined",
    });
    if (previous) {
      const diff = diffFeatureFlagSnapshots(
        snapshotRecord(previous),
        snapshotRecord(next)
      );
      if (diff.hasChanges) {
        this.emitRuntime({
          type: "change",
          provider: providerName,
          reason,
          changedKeys: diff.changedKeys,
          addedKeys: diff.addedKeys,
          removedKeys: diff.removedKeys,
          refreshedAt: now,
        });
      }
    }
    if (typeof firstError !== "undefined") {
      this.emitRuntime({
        type: "error",
        provider: providerName,
        reason,
        error: sanitizeFeatureFlagError(firstError),
        refreshedAt: now,
      });
    }
  }

  /**
   * Returns the warmed snapshot for a context as a plain record.
   *
   * @param context - Context whose snapshot to read; defaults to the active one.
   * @returns Evaluation details keyed by flag key.
   */
  snapshot(
    context: EvaluationContext = this.context
  ): Record<string, FlagEvaluationDetails<unknown>> {
    const snapshot = this.snapshots.get(contextKey(context));
    const result: Record<string, FlagEvaluationDetails<unknown>> = {};
    for (const key of this.keys) {
      const details = snapshot?.get(key);
      if (details) {
        result[key] = { flagKey: key, ...details };
      }
    }
    return result;
  }

  private details<T>(
    key: string,
    defaultValue: T,
    context: EvaluationContext,
    coerce: (details: ResolutionDetails<unknown>) => T | undefined
  ): FlagEvaluationDetails<T> {
    const startedAt = nowMs();
    const provider = this.provider.metadata?.name;
    const domain = this.metadata.domain;
    try {
      const result = this.computeDetails(key, defaultValue, context, coerce);
      featureFlagMetrics.recordEvaluation({
        flagKey: result.flagKey ?? key,
        variant: result.variant,
        reason: result.reason,
        errorCode: result.errorCode,
        provider,
        domain,
        source: "engine",
        latencyMs: elapsedMs(startedAt),
      });
      return result;
    } catch (error) {
      featureFlagMetrics.recordEvaluation({
        flagKey: key,
        reason: "ERROR",
        errorCode: "GENERAL",
        provider,
        domain,
        source: "engine",
        latencyMs: elapsedMs(startedAt),
      });
      throw error;
    }
  }

  private computeDetails<T>(
    key: string,
    defaultValue: T,
    context: EvaluationContext,
    coerce: (details: ResolutionDetails<unknown>) => T | undefined
  ): FlagEvaluationDetails<T> {
    const contextSnapshotKey = contextKey(context);
    const snapshot = this.snapshots.get(contextSnapshotKey);
    if (!snapshot) {
      return {
        ...errorDetails(
          defaultValue,
          this.status === "READY" ? "FLAG_NOT_FOUND" : "PROVIDER_NOT_READY"
        ),
        flagKey: key,
      };
    }
    if (this.ttlMs > 0) {
      const refreshedAt = this.snapshotRefreshedAt.get(contextSnapshotKey);
      if (!refreshedAt || Date.now() - refreshedAt >= this.ttlMs) {
        void this.refresh(context, "ttl-expired").catch(() => {
          // Fail-closed defaults are returned below; refresh records details.
        });
        return {
          ...errorDetails(defaultValue, "GENERAL"),
          flagKey: key,
          errorMessage: `Feature flag snapshot expired after ${this.ttlMs}ms`,
        };
      }
    }
    const details = snapshot.get(key);
    if (!details) {
      return { ...errorDetails(defaultValue, "FLAG_NOT_FOUND"), flagKey: key };
    }
    if (details.errorCode) {
      return {
        flagKey: key,
        value: defaultValue,
        variant: details.variant,
        reason: details.reason ?? "ERROR",
        errorCode: details.errorCode,
        errorMessage: details.errorMessage,
        flagMetadata: details.flagMetadata,
      };
    }
    const value = coerce(details);
    if (typeof value === "undefined") {
      return {
        ...errorDetails(defaultValue, "TYPE_MISMATCH"),
        flagKey: key,
      };
    }
    return {
      flagKey: key,
      value,
      variant: details.variant,
      reason: details.reason,
      flagMetadata: details.flagMetadata,
    };
  }

  /**
   * Evaluates a boolean flag synchronously from the warmed snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The resolved boolean value.
   */
  getBooleanValue(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = this.context
  ): boolean {
    return this.getBooleanDetails(key, defaultValue, context).value;
  }

  /**
   * Evaluates a boolean flag and returns full evaluation details.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The boolean evaluation details.
   */
  getBooleanDetails(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = this.context
  ): FlagEvaluationDetails<boolean> {
    return this.details(key, defaultValue, context, (details) => {
      if (details.value === undefined) return undefined;
      return featureFlagValueToBoolean(
        details.value as never
      );
    });
  }

  /**
   * Evaluates a string flag synchronously from the warmed snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The resolved string value.
   */
  getStringValue(
    key: string,
    defaultValue: string,
    context: EvaluationContext = this.context
  ): string {
    return this.getStringDetails(key, defaultValue, context).value;
  }

  /**
   * Evaluates a string flag and returns full evaluation details.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The string evaluation details.
   */
  getStringDetails(
    key: string,
    defaultValue: string,
    context: EvaluationContext = this.context
  ): FlagEvaluationDetails<string> {
    return this.details(key, defaultValue, context, (details) =>
      typeof details.value === "string"
        ? details.value
        : details.value &&
            typeof details.value === "object" &&
            typeof (details.value as { value?: unknown }).value === "string"
          ? ((details.value as { value: string }).value)
          : undefined
    );
  }

  /**
   * Evaluates a numeric flag synchronously from the warmed snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The resolved number value.
   */
  getNumberValue(
    key: string,
    defaultValue: number,
    context: EvaluationContext = this.context
  ): number {
    return this.getNumberDetails(key, defaultValue, context).value;
  }

  /**
   * Evaluates a numeric flag and returns full evaluation details.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The number evaluation details.
   */
  getNumberDetails(
    key: string,
    defaultValue: number,
    context: EvaluationContext = this.context
  ): FlagEvaluationDetails<number> {
    return this.details(key, defaultValue, context, (details) =>
      typeof details.value === "number" && Number.isFinite(details.value)
        ? details.value
        : undefined
    );
  }

  /**
   * Evaluates an object-valued flag synchronously from the warmed snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The resolved object value.
   */
  getObjectValue<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = this.context
  ): T {
    return this.getObjectDetails(key, defaultValue, context).value;
  }

  /**
   * Evaluates an object-valued flag and returns full evaluation details.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the flag is missing or fails.
   * @param context - Evaluation context; defaults to the active context.
   * @returns The object evaluation details.
   */
  getObjectDetails<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = this.context
  ): FlagEvaluationDetails<T> {
    return this.details(key, defaultValue, context, (details) =>
      details.value &&
      typeof details.value === "object" &&
      !Array.isArray(details.value)
        ? (details.value as T)
        : typeof details.value === "boolean"
          ? (details.value as unknown as T)
          : undefined
    );
  }

  /** Stops polling, shuts down the provider, and clears all cached snapshots. */
  async close(): Promise<void> {
    this.stopPolling();
    this.refreshInFlight.clear();
    try {
      await this.provider.shutdown?.();
    } finally {
      this.status = "NOT_READY";
      this.snapshots.clear();
      this.snapshotRefreshedAt.clear();
    }
  }
}
