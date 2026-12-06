import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ProviderMetadata,
  ResolutionDetails,
  SnapshotCapableProvider,
} from "../openfeature/types";

type ProviderWithRaw = FeatureFlagProvider & {
  resolveEvaluation?(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
  snapshot?(
    context: EvaluationContext
  ):
    | Record<string, ResolutionDetails<unknown>>
    | Promise<Record<string, ResolutionDetails<unknown>>>;
};

function isMiss(details: ResolutionDetails<unknown>): boolean {
  return (
    details.errorCode === "FLAG_NOT_FOUND" ||
    details.reason === "ERROR" && details.value === undefined
  );
}

/**
 * @summary Ordered provider composition.
 * @description The first provider (left to right) that resolves a key wins, so
 * `[repository, manifest, environment]` gives repository > manifest > environment.
 * A provider throwing or treating a key as not found is skipped; composition
 * happens at the provider layer, not in a second evaluator.
 */
export class CompositeFeatureFlagProvider
  implements FeatureFlagProvider, SnapshotCapableProvider
{
  readonly metadata: ProviderMetadata;

  constructor(private readonly providers: FeatureFlagProvider[] = []) {
    this.metadata = {
      name: `decaf-composite(${providers
        .map((provider) => provider.metadata?.name ?? "provider")
        .join(",")})`,
    };
  }

  private order(): ProviderWithRaw[] {
    return this.providers as ProviderWithRaw[];
  }

  async resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    for (const provider of this.order()) {
      try {
        const details = await provider.resolveBooleanEvaluation(
          key,
          defaultValue,
          context
        );
        if (!isMiss(details)) return details;
      } catch {
        continue;
      }
    }
    return {
      value: defaultValue,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    };
  }

  async resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    for (const provider of this.order()) {
      try {
        const details = await provider.resolveStringEvaluation(
          key,
          defaultValue,
          context
        );
        if (!isMiss(details)) return details;
      } catch {
        continue;
      }
    }
    return {
      value: defaultValue,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    };
  }

  async resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    for (const provider of this.order()) {
      try {
        const details = await provider.resolveNumberEvaluation(
          key,
          defaultValue,
          context
        );
        if (!isMiss(details)) return details;
      } catch {
        continue;
      }
    }
    return {
      value: defaultValue,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    };
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    for (const provider of this.order()) {
      try {
        const details = await provider.resolveObjectEvaluation(
          key,
          defaultValue,
          context
        );
        if (!isMiss(details)) return details;
      } catch {
        continue;
      }
    }
    return {
      value: defaultValue,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    };
  }

  async resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    for (const provider of this.order()) {
      try {
        if (typeof provider.resolveEvaluation === "function") {
          const details = await provider.resolveEvaluation(key, context);
          if (!isMiss(details)) return details;
          continue;
        }
        const details = await provider.resolveObjectEvaluation(
          key,
          undefined as unknown as JsonValue,
          context
        );
        if (!isMiss(details)) return details;
      } catch {
        continue;
      }
    }
    return {
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    };
  }

  async snapshot(
    context: EvaluationContext = {}
  ): Promise<Record<string, ResolutionDetails<unknown>>> {
    const merged: Record<string, ResolutionDetails<unknown>> = {};
    for (const provider of this.order()) {
      if (typeof provider.snapshot !== "function") continue;
      const details = await provider.snapshot(context);
      for (const [key, detail] of Object.entries(details)) {
        if (!(key in merged)) merged[key] = detail;
      }
    }
    return merged;
  }

  async initialize(
    context?: EvaluationContext,
    domain?: string
  ): Promise<void> {
    for (const provider of this.providers) {
      await provider.initialize?.(context, domain);
    }
  }

  async shutdown(): Promise<void> {
    for (const provider of [...this.providers].reverse()) {
      await provider.shutdown?.();
    }
  }

  async onContextChanged(
    oldContext: EvaluationContext,
    newContext: EvaluationContext
  ): Promise<void> {
    for (const provider of this.providers) {
      await provider.onContextChanged?.(oldContext, newContext);
    }
  }
}
