import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import type {
  FeatureFlagConfig,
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

export interface FeatureFlagRepositoryRow {
  key: string;
  enabled?: boolean;
  config?: FeatureFlagConfig | null;
}

export interface FeatureFlagRepositorySource {
  resolveFeatureFlags?(): Promise<FeatureFlagRegistry>;
  snapshot?(): Promise<FeatureFlagRegistry>;
  listEnabled?(): Promise<FeatureFlagRepositoryRow[]>;
}

export type RepositoryFailurePolicy = "fail-closed" | "ignore";

export interface RepositoryFeatureFlagProviderOptions {
  ttlMs?: number;
  failurePolicy?: RepositoryFailurePolicy;
  /** Environment provider (or registry) used as the base defaults. */
  fallback?: FeatureFlagProvider | FeatureFlagRegistry;
  normalizeAliases?: boolean;
  onError?: (error: unknown) => void;
}

/**
 * @summary Provider over persisted `FeatureFlag` rows with environment defaults.
 * @description Repository rows win over the fallback registry. Reads are served
 * from an atomically swapped snapshot; `refresh()` or `ttlMs` controls staleness.
 * A repository failure follows an explicit policy: `fail-closed` surfaces the
 * error (the engine returns the caller default) while `ignore` keeps the last
 * snapshot and still reports the failure through `onError`.
 */
export class RepositoryFeatureFlagProvider implements FeatureFlagProvider {
  readonly metadata = { name: "decaf-repository" };
  private readonly ttlMs: number;
  private readonly failurePolicy: RepositoryFailurePolicy;
  private readonly fallback?: FeatureFlagProvider | FeatureFlagRegistry;
  private readonly normalizeAliases: boolean;
  private readonly onError?: (error: unknown) => void;
  private snapshotValue: FeatureFlagRegistry = {};
  private refreshedAt = 0;
  private inFlight?: Promise<FeatureFlagRegistry>;
  private lastErrorValue?: unknown;

  constructor(
    private readonly source: FeatureFlagRepositorySource,
    options: RepositoryFeatureFlagProviderOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? 0;
    this.failurePolicy = options.failurePolicy ?? "fail-closed";
    this.fallback = options.fallback;
    this.normalizeAliases = options.normalizeAliases ?? true;
    this.onError = options.onError;
  }

  get lastError(): unknown {
    return this.lastErrorValue;
  }

  /** Forces the next read to refetch the repository snapshot. */
  refresh(): void {
    this.refreshedAt = 0;
    this.inFlight = undefined;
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

  private async ensureSnapshot(): Promise<FeatureFlagRegistry> {
    if (this.refreshedAt && Date.now() - this.refreshedAt < this.ttlMs) {
      return this.snapshotValue;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      let repository: FeatureFlagRegistry;
      try {
        repository = await this.load();
        this.lastErrorValue = undefined;
      } catch (error) {
        this.lastErrorValue = error;
        this.onError?.(error);
        if (this.failurePolicy === "fail-closed") throw error;
        repository = {};
      }
      const base = await this.fallbackRegistry();
      const merged = { ...base, ...repository };
      this.snapshotValue = cloneFeatureRegistry(merged);
      this.refreshedAt = Date.now();
      this.inFlight = undefined;
      return this.snapshotValue;
    })();
    return this.inFlight;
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

  /** Bulk snapshot as a plain map for hot-path consumers. */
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
