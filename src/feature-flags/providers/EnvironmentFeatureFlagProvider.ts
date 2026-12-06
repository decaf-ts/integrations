import { FeatureFlagEnvironment } from "../environment";
import type {
  EvaluationContext,
  FeatureFlagProvider,
  ResolutionDetails,
} from "../openfeature/types";
import type {
  FeatureFlagEnvironmentShape,
  FeatureFlagRegistry,
} from "../types";
import { normalizeFeatureName, readRawFeatureRegistry } from "../utils";
import { providerFromLookup, type ResolvedRaw } from "./support";

export interface EnvironmentFeatureFlagProviderOptions {
  source?: Pick<FeatureFlagEnvironmentShape, "featureFlag">;
  registry?: FeatureFlagRegistry;
  /** Also resolve legacy normalized aliases for raw keys. Default `true`. */
  normalizeAliases?: boolean;
}

/**
 * @summary OpenFeature-compatible provider over the decaf environment registry.
 * @description Provider keys are opaque/raw; legacy normalized aliases are
 * still resolvable so existing `FEATURE_ALPHA`-style environment names work.
 */
export class EnvironmentFeatureFlagProvider implements FeatureFlagProvider {
  readonly metadata = { name: "decaf-environment" };
  private readonly registry: FeatureFlagRegistry;
  private readonly normalizeAliases: boolean;

  constructor(options: EnvironmentFeatureFlagProviderOptions = {}) {
    this.registry = options.registry
      ? { ...options.registry }
      : readRawFeatureRegistry(
          (options.source ?? FeatureFlagEnvironment).featureFlag
        );
    this.normalizeAliases = options.normalizeAliases ?? true;
  }

  private lookup(key: string): ResolvedRaw {
    if (Object.prototype.hasOwnProperty.call(this.registry, key)) {
      return { found: true, value: this.registry[key] };
    }
    if (this.normalizeAliases) {
      const alias = normalizeFeatureName(key);
      if (Object.prototype.hasOwnProperty.call(this.registry, alias)) {
        return { found: true, value: this.registry[alias] };
      }
      const raw = Object.keys(this.registry).find(
        (entry) => normalizeFeatureName(entry) === alias
      );
      if (raw) return { found: true, value: this.registry[raw] };
    }
    return { found: false };
  }

  /** Synchronous raw lookup used to preload decorated keys. */
  resolveSync(key: string): ResolutionDetails<unknown> | undefined {
    const found = this.lookup(key);
    return found.found
      ? { value: found.value, reason: "STATIC" }
      : undefined;
  }

  private readonly delegate = providerFromLookup(
    this.metadata.name,
    (key): ResolvedRaw => this.lookup(key)
  );

  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    return this.delegate.resolveBooleanEvaluation(key, defaultValue, context);
  }

  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    return this.delegate.resolveStringEvaluation(key, defaultValue, context);
  }

  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    return this.delegate.resolveNumberEvaluation(key, defaultValue, context);
  }

  resolveObjectEvaluation<T extends import("../openfeature/types").JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    return this.delegate.resolveObjectEvaluation(key, defaultValue, context);
  }

  resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    return this.delegate.resolveEvaluation(key, context);
  }

  /** The full raw registry as a bulk snapshot. */
  snapshot(): Record<string, ResolutionDetails<unknown>> {
    return Object.fromEntries(
      Object.entries(this.registry).map(([key, value]) => [
        key,
        { value, reason: "STATIC" as const },
      ])
    );
  }
}
