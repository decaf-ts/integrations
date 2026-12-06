import type { Logger } from "@decaf-ts/logging";
import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ProviderMetadata,
  ResolutionDetails,
} from "./types";

/**
 * @summary Structurally wraps any standard OpenFeature provider.
 * @description No `@openfeature/server-sdk` import is required; an SDK provider
 * is assignable to {@link FeatureFlagProvider}. Lifecycle calls are forwarded.
 */
export class OpenFeatureProvider implements FeatureFlagProvider {
  readonly metadata: ProviderMetadata;
  readonly runsOn?: "server" | "client";
  readonly domainScoped?: boolean;

  constructor(private readonly provider: FeatureFlagProvider) {
    this.metadata = {
      name: provider?.metadata?.name ?? "openfeature",
    };
    this.runsOn = provider?.runsOn;
    this.domainScoped = provider?.domainScoped;
  }

  initialize(context?: EvaluationContext, domain?: string): Promise<void> {
    return Promise.resolve(this.provider.initialize?.(context, domain));
  }

  shutdown(): Promise<void> {
    return Promise.resolve(this.provider.shutdown?.());
  }

  onContextChanged(
    oldContext: EvaluationContext,
    newContext: EvaluationContext
  ): Promise<void> {
    return Promise.resolve(
      this.provider.onContextChanged?.(oldContext, newContext)
    );
  }

  track(
    name: string,
    context: EvaluationContext,
    details: Record<string, JsonValue>
  ): void {
    this.provider.track?.(name, context, details);
  }

  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<boolean>> {
    return this.provider.resolveBooleanEvaluation(
      key,
      defaultValue,
      context,
      logger
    );
  }

  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<string>> {
    return this.provider.resolveStringEvaluation(
      key,
      defaultValue,
      context,
      logger
    );
  }

  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<number>> {
    return this.provider.resolveNumberEvaluation(
      key,
      defaultValue,
      context,
      logger
    );
  }

  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<T>> {
    return this.provider.resolveObjectEvaluation<T>(
      key,
      defaultValue,
      context,
      logger
    );
  }

  resolveEvaluation(
    key: string,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<unknown>> {
    const provider = this.provider as FeatureFlagProvider & {
      resolveEvaluation?(
        key: string,
        context: EvaluationContext,
        logger?: Logger
      ): Promise<ResolutionDetails<unknown>>;
    };
    if (typeof provider.resolveEvaluation === "function") {
      return provider.resolveEvaluation(key, context, logger);
    }
    return this.provider.resolveBooleanEvaluation(key, false, context, logger);
  }
}
