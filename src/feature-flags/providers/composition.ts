/**
 * @module integrations/feature-flags/providers/composition
 * @summary Provider composition gates and delegating provider base class.
 */
import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";

/**
 * Gate deciding whether an enabled provider result may be returned. Returning
 * `false` (or throwing) yields the caller default with reason `DISABLED`.
 */
export type CompositionGate = (
  key: string,
  context: EvaluationContext,
  details: ResolutionDetails<unknown>
) => boolean | Promise<boolean>;

/** Provider augmented with the raw `resolveEvaluation` extension method. */
export type GatedProvider = FeatureFlagProvider & {
  /** Resolves the raw provider value for a key and context. */
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
};

/** Base class for provider decorators that delegate to an inner provider. */
export abstract class ProviderDelegate implements FeatureFlagProvider {
  protected constructor(protected readonly inner: FeatureFlagProvider) {}

  /** Metadata forwarded from the inner provider. */
  get metadata(): { name: string } {
    return this.inner.metadata;
  }

  /** Forwards initialization to the inner provider. */
  initialize(context?: EvaluationContext, domain?: string): Promise<void> {
    return Promise.resolve(this.inner.initialize?.(context, domain));
  }

  /** Forwards shutdown to the inner provider. */
  shutdown(): Promise<void> {
    return Promise.resolve(this.inner.shutdown?.());
  }

  /** Forwards context-change notifications to the inner provider. */
  onContextChanged(
    oldContext: EvaluationContext,
    newContext: EvaluationContext
  ): Promise<void> {
    return Promise.resolve(
      this.inner.onContextChanged?.(oldContext, newContext)
    );
  }

  /** Forwards boolean flag resolution to the inner provider. */
  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext
  ): Promise<ResolutionDetails<boolean>> {
    return this.inner.resolveBooleanEvaluation(key, defaultValue, context);
  }

  /** Forwards string flag resolution to the inner provider. */
  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<string>> {
    return this.inner.resolveStringEvaluation(key, defaultValue, context);
  }

  /** Forwards numeric flag resolution to the inner provider. */
  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext
  ): Promise<ResolutionDetails<number>> {
    return this.inner.resolveNumberEvaluation(key, defaultValue, context);
  }

  /** Forwards object flag resolution to the inner provider. */
  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext
  ): Promise<ResolutionDetails<T>> {
    return this.inner.resolveObjectEvaluation<T>(
      key,
      defaultValue,
      context
    );
  }

  /** Forwards raw evaluation, falling back to boolean resolution when absent. */
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>> {
    const provider = this.inner as FeatureFlagProvider & {
      resolveEvaluation?(
        key: string,
        context: EvaluationContext
      ): Promise<ResolutionDetails<unknown>>;
    };
    return typeof provider.resolveEvaluation === "function"
      ? provider.resolveEvaluation(key, context)
      : this.inner.resolveBooleanEvaluation(key, false, context);
  }
}

function disallowed<T>(
  details: ResolutionDetails<T>,
  defaultValue: T
): ResolutionDetails<T> {
  return {
    ...details,
    value: defaultValue,
    reason: "DISABLED",
  };
}

/**
 * @summary Wraps a provider with a composition gate.
 * @description Only enabled values reach the gate; a failing gate returns the
 * caller default with reason `DISABLED`. This keeps composition at the provider
 * layer so the OpenFeature client stays thin.
 */
export function gatedProvider(
  name: string,
  base: FeatureFlagProvider,
  gate: CompositionGate
): GatedProvider {
  const shouldAllow = async (
    key: string,
    context: EvaluationContext,
    details: ResolutionDetails<unknown>
  ): Promise<boolean> => {
    try {
      return await gate(key, context, details);
    } catch {
      return false;
    }
  };

  return {
    metadata: { name },
    runsOn: base.runsOn,
    domainScoped: base.domainScoped,
    initialize(context?: EvaluationContext, domain?: string): Promise<void> {
      return Promise.resolve(base.initialize?.(context, domain));
    },
    shutdown(): Promise<void> {
      return Promise.resolve(base.shutdown?.());
    },
    onContextChanged(
      oldContext: EvaluationContext,
      newContext: EvaluationContext
    ): Promise<void> {
      return Promise.resolve(base.onContextChanged?.(oldContext, newContext));
    },
    track(
      name: string,
      context: EvaluationContext,
      details: Record<string, JsonValue>
    ): void {
      base.track?.(name, context, details);
    },
    async resolveBooleanEvaluation(key, defaultValue, context) {
      const details = await base.resolveBooleanEvaluation(
        key,
        defaultValue,
        context
      );
      if (details.errorCode || !details.value) return details;
      return (await shouldAllow(key, context, details))
        ? details
        : disallowed(details, defaultValue);
    },
    async resolveStringEvaluation(key, defaultValue, context) {
      const details = await base.resolveStringEvaluation(
        key,
        defaultValue,
        context
      );
      if (details.errorCode || !details.value) return details;
      return (await shouldAllow(key, context, details))
        ? details
        : disallowed(details, defaultValue);
    },
    async resolveNumberEvaluation(key, defaultValue, context) {
      const details = await base.resolveNumberEvaluation(
        key,
        defaultValue,
        context
      );
      if (details.errorCode || details.value === 0) return details;
      return (await shouldAllow(key, context, details))
        ? details
        : disallowed(details, defaultValue);
    },
    async resolveObjectEvaluation<T extends JsonValue>(
      key: string,
      defaultValue: T,
      context: EvaluationContext
    ): Promise<ResolutionDetails<T>> {
      const details = await base.resolveObjectEvaluation(
        key,
        defaultValue,
        context
      );
      if (details.errorCode) return details;
      return (await shouldAllow(key, context, details))
        ? details
        : disallowed(details, defaultValue);
    },
    async resolveEvaluation(key, context) {
      const provider = base as FeatureFlagProvider & {
        resolveEvaluation?(
          key: string,
          context: EvaluationContext
        ): Promise<ResolutionDetails<unknown>>;
      };
      const details =
        typeof provider.resolveEvaluation === "function"
          ? await provider.resolveEvaluation(key, context)
          : await base.resolveBooleanEvaluation(key, false, context);
      if (details.errorCode) return details;
      return (await shouldAllow(key, context, details))
        ? details
        : disallowed(details, undefined);
    },
  };
}
