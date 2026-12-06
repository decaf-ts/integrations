import { FeatureFlagEnvironment } from "../environment";
import type {
  EvaluationContext,
  FeatureFlagClient,
  FeatureFlagEngineOptions,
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
import { EnvironmentFeatureFlagProvider } from "../providers/EnvironmentFeatureFlagProvider";
import { NoopProvider } from "../providers/NoopProvider";
import {
  featureFlagValueToBoolean,
  normalizeFeatureName,
  readRawFeatureRegistry,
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

  constructor(private readonly options: FeatureFlagEngineOptions = {}) {
    for (const key of options.keys ?? []) {
      this.keys.add(key);
      this.allKeys.add(key);
    }
  }

  get metadata(): { domain: string } {
    return { domain: this.options.domain ?? "default" };
  }

  get providerStatus(): ProviderStatus {
    return this.status;
  }

  /** The current runtime evaluation context. */
  get currentContext(): EvaluationContext {
    return this.context;
  }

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
    engine.status = "READY";
    return engine;
  }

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

  registeredKeys(): string[] {
    return [...this.allKeys];
  }

  addHooks(...hooks: Hook[]): void {
    this.hooks.push(...hooks);
  }

  addHandler(event: ProviderEvent, handler: ProviderEventHandler): void {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
  }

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

  async initialize(context: EvaluationContext = {}): Promise<this> {
    this.context = context;
    this.provider = this.options.provider ?? new EnvironmentFeatureFlagProvider();
    if (this.provider.metadata?.name === "decaf-noop" && !this.options.provider) {
      this.provider = new EnvironmentFeatureFlagProvider();
    }
    try {
      await this.provider.initialize?.(context, this.metadata.domain);
      await this.refresh(context);
      this.status = "READY";
      this.emit(ProviderEvents.PROVIDER_READY, {
        provider: this.provider.metadata?.name,
      });
    } catch (error) {
      this.status = "ERROR";
      this.emit(ProviderEvents.PROVIDER_ERROR, error);
      throw error;
    }
    return this;
  }

  async setContext(context: EvaluationContext): Promise<void> {
    const oldContext = this.context;
    this.context = context;
    try {
      await this.provider.onContextChanged?.(oldContext, context);
    } catch (error) {
      this.emit(ProviderEvents.PROVIDER_ERROR, error);
    }
    await this.refresh(context);
  }

  async warm(context: EvaluationContext): Promise<void> {
    await this.refresh(context);
  }

  async refresh(context: EvaluationContext = this.context): Promise<void> {
    const next: ContextSnapshot = new Map();
    const provider = this.provider as ProviderWithRaw;
    for (const key of this.keys) {
      try {
        const details =
          typeof provider.resolveEvaluation === "function"
            ? await provider.resolveEvaluation(key, context)
            : await provider.resolveBooleanEvaluation(key, false, context);
        next.set(key, details);
      } catch (error) {
        next.set(key, {
          value: undefined,
          reason: "ERROR",
          errorCode: "GENERAL",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.snapshots.set(contextKey(context), next);
  }

  /** Returns the warmed snapshot for a context as a plain record. */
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
    const snapshot = this.snapshots.get(contextKey(context));
    if (!snapshot) {
      return {
        ...errorDetails(
          defaultValue,
          this.status === "READY" ? "FLAG_NOT_FOUND" : "PROVIDER_NOT_READY"
        ),
        flagKey: key,
      };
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

  getBooleanValue(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = this.context
  ): boolean {
    return this.getBooleanDetails(key, defaultValue, context).value;
  }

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

  getStringValue(
    key: string,
    defaultValue: string,
    context: EvaluationContext = this.context
  ): string {
    return this.getStringDetails(key, defaultValue, context).value;
  }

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

  getNumberValue(
    key: string,
    defaultValue: number,
    context: EvaluationContext = this.context
  ): number {
    return this.getNumberDetails(key, defaultValue, context).value;
  }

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

  getObjectValue<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = this.context
  ): T {
    return this.getObjectDetails(key, defaultValue, context).value;
  }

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

  async close(): Promise<void> {
    try {
      await this.provider.shutdown?.();
    } finally {
      this.status = "NOT_READY";
      this.snapshots.clear();
    }
  }
}
