import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";

/** A provider that knows no flags and always returns the caller default. */
export class NoopProvider implements FeatureFlagProvider {
  readonly metadata = { name: "decaf-noop" };

  async resolveBooleanEvaluation(
    _key: string,
    defaultValue: boolean
  ): Promise<ResolutionDetails<boolean>> {
    return { value: defaultValue, reason: "DEFAULT", errorCode: "FLAG_NOT_FOUND" };
  }

  async resolveStringEvaluation(
    _key: string,
    defaultValue: string
  ): Promise<ResolutionDetails<string>> {
    return { value: defaultValue, reason: "DEFAULT", errorCode: "FLAG_NOT_FOUND" };
  }

  async resolveNumberEvaluation(
    _key: string,
    defaultValue: number
  ): Promise<ResolutionDetails<number>> {
    return { value: defaultValue, reason: "DEFAULT", errorCode: "FLAG_NOT_FOUND" };
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    _key: string,
    defaultValue: T
  ): Promise<ResolutionDetails<T>> {
    return { value: defaultValue, reason: "DEFAULT", errorCode: "FLAG_NOT_FOUND" };
  }

  async resolveEvaluation(
    _key: string,
    _context?: EvaluationContext
  ): Promise<ResolutionDetails<unknown>> {
    return { value: undefined, reason: "DEFAULT", errorCode: "FLAG_NOT_FOUND" };
  }
}
