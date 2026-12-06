import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import { featureFlagValueToBoolean } from "../utils";

export interface ResolvedRaw {
  found: boolean;
  value?: unknown;
}

export function missingDetails<T>(
  defaultValue: T,
  reason: ResolutionDetails<T>["reason"] = "DEFAULT",
  errorCode?: ResolutionDetails<T>["errorCode"]
): ResolutionDetails<T> {
  return { value: defaultValue, reason, errorCode };
}

export function booleanDetails(
  value: unknown,
  _defaultValue: boolean
): ResolutionDetails<boolean> {
  return {
    value: featureFlagValueToBoolean(value as never),
    reason: "STATIC",
  };
}

export function stringDetails(
  value: unknown,
  defaultValue: string
): ResolutionDetails<string> {
  if (typeof value === "string") {
    return { value, reason: "STATIC" };
  }
  if (typeof value === "object" && value && typeof (value as any).value === "string") {
    return { value: (value as any).value as string, reason: "STATIC" };
  }
  return {
    value: defaultValue,
    reason: "ERROR",
    errorCode: "TYPE_MISMATCH",
  };
}

export function numberDetails(
  value: unknown,
  defaultValue: number
): ResolutionDetails<number> {
  if (typeof value === "number" && Number.isFinite(value)) {
    return { value, reason: "STATIC" };
  }
  if (typeof value === "object" && value && typeof (value as any).value === "number") {
    return { value: (value as any).value as number, reason: "STATIC" };
  }
  return {
    value: defaultValue,
    reason: "ERROR",
    errorCode: "TYPE_MISMATCH",
  };
}

export function objectDetails<T extends JsonValue>(
  value: unknown,
  defaultValue: T
): ResolutionDetails<T> {
  if (typeof value === "boolean") {
    return { value: value as unknown as T, reason: "STATIC" };
  }
  if (value && typeof value === "object") {
    return { value: value as T, reason: "STATIC" };
  }
  return {
    value: defaultValue,
    reason: "ERROR",
    errorCode: "TYPE_MISMATCH",
  };
}

export function rawDetails(value: unknown): ResolutionDetails<unknown> {
  return { value, reason: "STATIC" };
}

/**
 * Resolves all four typed evaluations plus the raw extension from one lookup
 * function. Used by the environment/repository/composite/manifest providers.
 */
export function providerFromLookup(
  metadataName: string,
  lookup: (
    key: string,
    context: EvaluationContext
  ) => ResolvedRaw | Promise<ResolvedRaw>
): FeatureFlagProvider & {
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
} {
  const resolveRaw = async (
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>> => {
    const found = await lookup(key, context);
    if (!found.found) {
      return {
        value: undefined,
        reason: "ERROR",
        errorCode: "FLAG_NOT_FOUND",
      };
    }
    return rawDetails(found.value);
  };

  return {
    metadata: { name: metadataName },
    resolveEvaluation: resolveRaw,
    async resolveBooleanEvaluation(key, defaultValue, context) {
      const found = await lookup(key, context);
      return found.found
        ? booleanDetails(found.value, defaultValue)
        : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
    },
    async resolveStringEvaluation(key, defaultValue, context) {
      const found = await lookup(key, context);
      return found.found
        ? stringDetails(found.value, defaultValue)
        : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
    },
    async resolveNumberEvaluation(key, defaultValue, context) {
      const found = await lookup(key, context);
      return found.found
        ? numberDetails(found.value, defaultValue)
        : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
    },
    async resolveObjectEvaluation<T extends JsonValue>(
      key: string,
      defaultValue: T,
      context: EvaluationContext
    ): Promise<ResolutionDetails<T>> {
      const found = await lookup(key, context);
      return found.found
        ? objectDetails(found.value, defaultValue)
        : missingDetails<T>(defaultValue, "ERROR", "FLAG_NOT_FOUND");
    },
  };
}
