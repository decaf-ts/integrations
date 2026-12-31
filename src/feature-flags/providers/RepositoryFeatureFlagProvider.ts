/**
 * @module integrations/feature-flags/providers/RepositoryFeatureFlagProvider
 * @summary Provider that merges persisted feature-flag rows with environment defaults.
 */
import {
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
} from "../constants";
import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import type {
  FeatureFlagConfig,
  FeatureFlagRefreshOptions,
  FeatureFlagRegistry,
  FeatureFlagValue,
} from "../types";
import { cloneFeatureRegistry, normalizeFeatureName } from "../utils";
import {
  booleanDetails,
  missingDetails,
  numberDetails,
  objectDetails,
  rawDetails,
  stringDetails,
  type ResolvedRaw,
} from "./support";
import { EnvironmentFeatureFlagProvider } from "./EnvironmentFeatureFlagProvider";
import { FeatureFlagRefreshScheduler } from "../FeatureFlagRefreshScheduler";

/** One persisted feature-flag row consumed by the repository provider. */
export interface FeatureFlagRepositoryRow {
  /** Normalized flag key. */
  key: string;
  /** Whether the flag is enabled. */
  enabled?: boolean;
  /** Rich flag configuration, when stored. */
  config?: FeatureFlagConfig | null;
}

/** Structural source used to load persisted feature flags. */
export interface FeatureFlagRepositorySource {
  /** Resolves the full feature registry, when supported. */
  resolveFeatureFlags?(): Promise<FeatureFlagRegistry>;
  /** Returns a flag snapshot, when supported. */
  snapshot?(): Promise<FeatureFlagRegistry>;
  /** Lists enabled flag rows, when supported. */
  listEnabled?(): Promise<FeatureFlagRepositoryRow[]>;
}

/** Behavior when the repository source fails to load. */
export type RepositoryFailurePolicy = "fail-closed" | "ignore";

/** Options for {@link RepositoryFeatureFlagProvider}. */
export interface RepositoryFeatureFlagProviderOptions
  extends FeatureFlagRefreshOptions {
  /**
   * Snapshot TTL in ms. Defaults to `FEATURE_FLAG_DEFAULT_TTL_MS` (60 000).
   * `0` is an explicit no-cache opt-out and reloads on every lookup.
   */
  ttlMs?: number;
  /**
   * Maximum age (ms) the `"ignore"` policy may retain the last-known-good
   * snapshot after a failed refresh. Defaults to `ttlMs`.
   */
  maxStaleMs?: number;
  /** Repository failure policy. Defaults to `"fail-closed"`. */
  failurePolicy?: RepositoryFailurePolicy;
  /** Environment provider (or registry) used as the base defaults. */
  fallback?: FeatureFlagProvider | FeatureFlagRegistry;
  /** Whether to match keys by normalized aliases. Defaults to `true`. */
  normalizeAliases?: boolean;
  /** Callback invoked when repository loading fails. */
  onError?: (error: unknown) => void;
  /** Called when `"ignore"` serves a last-known-good snapshot inside maxStale. */
  onStale?: (info: { ageMs: number; maxStaleMs: number }) => void;
}

/**
 * @summary Provider over persisted `FeatureFlag` rows with environment defaults.
 * @description Repository rows win over the fallback registry. Reads are served
 * from an atomically swapped snapshot; `refresh()` or `ttlMs` controls staleness
 * (default 60 000 ms; `0` disables caching). A repository failure follows an
 * explicit policy: `fail-closed` never serves stale values beyond TTL and
 * surfaces the error (the engine returns the caller default with error details)
 * while `ignore` retains the last-known-good snapshot only up to `maxStaleMs`
 * (default = TTL), reports the failure through `onError`/`onStale`, and falls
 * back to safe defaults once the stale window expires.
 */
export class RepositoryFeatureFlagProvider implements FeatureFlagProvider {
  /** Provider metadata identifying this as the repository provider. */
  readonly metadata = { name: "decaf-repository" };
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly pollIntervalMs: number;
  private readonly failurePolicy: RepositoryFailurePolicy;
  private readonly fallback?: FeatureFlagProvider | FeatureFlagRegistry;
  private readonly normalizeAliases: boolean;
  private readonly onError?: (error: unknown) => void;
  private readonly onStale?: (info: {
    ageMs: number;
    maxStaleMs: number;
  }) => void;
  private snapshotValue: FeatureFlagRegistry = {};
  private refreshedAt = 0;
  private lastKnownGood?: { registry: FeatureFlagRegistry; at: number };
  private inFlight?: Promise<FeatureFlagRegistry>;
  private lastErrorValue?: unknown;
  private scheduler?: FeatureFlagRefreshScheduler;

  /**
   * Creates the repository provider.
   *
   * @param source - Repository source exposing flags to load.
   * @param options - TTL, stale policy, fallback, and polling options.
   */
  constructor(
    private readonly source: FeatureFlagRepositorySource,
    options: RepositoryFeatureFlagProviderOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? FEATURE_FLAG_DEFAULT_TTL_MS;
    this.maxStaleMs = options.maxStaleMs ?? this.ttlMs;
    this.pollIntervalMs =
      options.pollIntervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    this.failurePolicy = options.failurePolicy ?? "fail-closed";
    this.fallback = options.fallback;
    this.normalizeAliases = options.normalizeAliases ?? true;
    this.onError = options.onError;
    this.onStale = options.onStale;
    if (options.polling) this.startPolling();
  }

  /** Last repository loading error, cleared after a successful load. */
  get lastError(): unknown {
    return this.lastErrorValue;
  }

  /** Epoch timestamp (ms) of the last successful snapshot load. */
  get lastRefreshAt(): number {
    return this.refreshedAt;
  }

  /** Whether background polling is currently running. */
  get polling(): boolean {
    return !!this.scheduler?.isRunning;
  }

  /** Forces the next read to refetch the repository snapshot. */
  refresh(): void {
    this.refreshedAt = 0;
  }

  /**
   * Forces an immediate refresh and returns the new snapshot.
   *
   * @returns A copy of the reloaded registry.
   */
  async reloadSnapshot(): Promise<FeatureFlagRegistry> {
    this.refreshedAt = 0;
    return this.ensureSnapshot();
  }

  /**
   * Async alias for {@link reloadSnapshot} used by schedulers.
   *
   * @returns A copy of the reloaded registry.
   */
  refreshNow(): Promise<FeatureFlagRegistry> {
    return this.reloadSnapshot();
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
      provider: this.metadata.name,
      refresh: () => this.reloadSnapshot(),
    });
    this.scheduler.start();
  }

  /** Stops background polling if running. */
  stopPolling(): void {
    this.scheduler?.stop();
    this.scheduler = undefined;
  }

  /** Stops polling and releases provider resources. */
  async close(): Promise<void> {
    this.stopPolling();
  }

  private async fallbackRegistry(): Promise<FeatureFlagRegistry> {
    if (!this.fallback) return {};
    if (!("metadata" in (this.fallback as object))) {
      return cloneFeatureRegistry(this.fallback as FeatureFlagRegistry);
    }
    const provider = this.fallback as FeatureFlagProvider & {
      snapshot?: (
        context?: EvaluationContext
      ) =>
        | Record<string, ResolutionDetails<unknown>>
        | Promise<Record<string, ResolutionDetails<unknown>>>;
    };
    if (typeof provider.snapshot !== "function") return {};
    const details = await provider.snapshot({});
    const registry: FeatureFlagRegistry = {};
    for (const [key, detail] of Object.entries(details)) {
      if (detail && detail.value !== undefined) {
        registry[key] = detail.value as FeatureFlagValue;
      }
    }
    return registry;
  }

  private async load(): Promise<FeatureFlagRegistry> {
    if (this.source.resolveFeatureFlags) {
      return cloneFeatureRegistry(await this.source.resolveFeatureFlags());
    }
    if (this.source.snapshot) {
      return cloneFeatureRegistry(await this.source.snapshot());
    }
    if (this.source.listEnabled) {
      const rows = await this.source.listEnabled();
      const registry: FeatureFlagRegistry = {};
      for (const row of rows) {
        const value: FeatureFlagValue =
          typeof row.enabled === "boolean"
            ? row.enabled
              ? row.config ?? true
              : false
            : row.config ?? true;
        registry[row.key] = value;
      }
      return registry;
    }
    throw new Error(
      "RepositoryFeatureFlagProvider source must expose resolveFeatureFlags(), snapshot(), or listEnabled()"
    );
  }

  private async loadSnapshot(): Promise<FeatureFlagRegistry> {
    let repository: FeatureFlagRegistry;
    try {
      repository = await this.load();
      this.lastErrorValue = undefined;
    } catch (error) {
      this.lastErrorValue = error;
      this.onError?.(error);
      if (this.failurePolicy === "fail-closed") {
        // Never serve a stale snapshot beyond TTL under fail-closed.
        this.snapshotValue = {};
        this.refreshedAt = 0;
        this.lastKnownGood = undefined;
        throw error;
      }
      const now = Date.now();
      if (
        this.lastKnownGood &&
        now - this.lastKnownGood.at <= this.maxStaleMs
      ) {
        const ageMs = now - this.lastKnownGood.at;
        this.snapshotValue = cloneFeatureRegistry(
          this.lastKnownGood.registry
        );
        this.refreshedAt = this.lastKnownGood.at;
        this.onStale?.({ ageMs, maxStaleMs: this.maxStaleMs });
        return cloneFeatureRegistry(this.snapshotValue);
      }
      // No usable last-known-good within maxStale: serve safe defaults only.
      this.lastKnownGood = undefined;
      const base = await this.fallbackRegistry().catch(() => ({}));
      this.snapshotValue = cloneFeatureRegistry(base);
      this.refreshedAt = Date.now();
      return cloneFeatureRegistry(this.snapshotValue);
    }
    const base = await this.fallbackRegistry();
    const merged = { ...base, ...repository };
    const snapshot = cloneFeatureRegistry(merged);
    const now = Date.now();
    this.snapshotValue = snapshot;
    this.refreshedAt = now;
    this.lastKnownGood = {
      registry: cloneFeatureRegistry(snapshot),
      at: now,
    };
    return cloneFeatureRegistry(snapshot);
  }

  private async ensureSnapshot(): Promise<FeatureFlagRegistry> {
    if (this.ttlMs > 0 && this.refreshedAt) {
      const ageMs = Date.now() - this.refreshedAt;
      const beyondStale =
        this.failurePolicy === "ignore" &&
        this.lastErrorValue !== undefined &&
        ageMs > this.maxStaleMs;
      if (ageMs < this.ttlMs && !beyondStale) {
        return this.snapshotValue;
      }
    }
    if (this.inFlight) return this.inFlight;
    const run: Promise<FeatureFlagRegistry> = this.loadSnapshot().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async lookup(
    key: string,
    _context: EvaluationContext
  ): Promise<ResolvedRaw> {
    const registry = await this.ensureSnapshot();
    if (Object.prototype.hasOwnProperty.call(registry, key)) {
      return { found: true, value: registry[key] };
    }
    if (this.normalizeAliases) {
      const alias = normalizeFeatureName(key);
      for (const [entryKey, value] of Object.entries(registry)) {
        if (
          entryKey === alias ||
          normalizeFeatureName(entryKey) === alias
        ) {
          return { found: true, value };
        }
      }
    }
    return { found: false };
  }

  /**
   * Resolves a boolean flag from the repository snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the key is missing.
   * @param context - Evaluation context.
   * @returns Boolean resolution details.
   */
  async resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    const found = await this.lookup(key, context);
    return found.found
      ? booleanDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  /**
   * Resolves a string flag from the repository snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the key is missing or mismatched.
   * @param context - Evaluation context.
   * @returns String resolution details.
   */
  async resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    const found = await this.lookup(key, context);
    return found.found
      ? stringDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  /**
   * Resolves a numeric flag from the repository snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the key is missing or mismatched.
   * @param context - Evaluation context.
   * @returns Number resolution details.
   */
  async resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    const found = await this.lookup(key, context);
    return found.found
      ? numberDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  /**
   * Resolves an object-valued flag from the repository snapshot.
   *
   * @param key - Feature flag key.
   * @param defaultValue - Value returned when the key is missing or mismatched.
   * @param context - Evaluation context.
   * @returns Object resolution details.
   */
  async resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    const found = await this.lookup(key, context);
    return found.found
      ? objectDetails(found.value, defaultValue)
      : missingDetails<T>(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  /**
   * Resolves a flag's raw configured value from the repository snapshot.
   *
   * @param key - Feature flag key.
   * @param context - Evaluation context.
   * @returns Raw resolution details.
   */
  async resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    const found = await this.lookup(key, context);
    return found.found
      ? rawDetails(found.value)
      : {
          value: undefined,
          reason: "ERROR",
          errorCode: "FLAG_NOT_FOUND",
        };
  }

  /**
   * Bulk snapshot as a plain map for hot-path consumers.
   *
   * @param _context - Evaluation context (repository flags are context-free).
   * @returns Resolution details keyed by flag key.
   */
  async snapshot(
    _context: EvaluationContext = {}
  ): Promise<Record<string, ResolutionDetails<unknown>>> {
    const registry = await this.ensureSnapshot();
    return Object.fromEntries(
      Object.entries(registry).map(([key, value]) => [
        key,
        rawDetails(value),
      ])
    );
  }
}

export { EnvironmentFeatureFlagProvider };
