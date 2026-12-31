/**
 * @module integrations/feature-flags/providers/support
 * @summary Shared resolution-detail builders and lookup-based provider factory.
 */
import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import { featureFlagValueToBoolean, sanitizeFeatureFlagError } from "../utils";

/** Result of a provider lookup: whether the key was found and its raw value. */
export interface ResolvedRaw {
  /** Whether the key exists in the provider. */
  found: boolean;
  /** Raw stored value, when found. */
  value?: unknown;
}

/**
 * Builds a missing-key resolution returning the caller default with the given
 * reason and optional error code.
 *
 * @param defaultValue - Caller-provided default value.
 * @param reason - Evaluation reason. Defaults to `"DEFAULT"`.
 * @param errorCode - Optional error code.
 * @returns Resolution details for a missing flag.
 */
export function missingDetails<T>(
  defaultValue: T,
  reason: ResolutionDetails<T>["reason"] = "DEFAULT",
  errorCode?: ResolutionDetails<T>["errorCode"]
): ResolutionDetails<T> {
  return { value: defaultValue, reason, errorCode };
}

/**
 * Fail-closed resolution details carrying the provider error message.
 *
 * Used when a refresh fails or no warm snapshot is available so callers
 * receive the safe default together with the provider error details.
 *
 * @param defaultValue - Caller-provided default value.
 * @param error - Error to sanitize into `errorMessage`.
 * @param errorCode - Error code. Defaults to `"GENERAL"`.
 * @returns Fail-closed resolution details.
 */
export function failureDetails<T>(
  defaultValue: T,
  error: unknown,
  errorCode: ResolutionDetails<T>["errorCode"] = "GENERAL"
): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: "ERROR",
    errorCode,
    errorMessage: sanitizeFeatureFlagError(error),
  };
}

/**
 * Converts a stored feature value into boolean resolution details.
 *
 * @param value - Raw stored feature value.
 * @param _defaultValue - Caller default (unused for boolean conversion).
 * @returns Boolean resolution details.
 */
export function booleanDetails(
  value: unknown,
  _defaultValue: boolean
): ResolutionDetails<boolean> {
  return {
    value: featureFlagValueToBoolean(value as never),
    reason: "STATIC",
  };
}

/**
 * Converts a stored feature value into string resolution details, accepting
 * strings and `{ value: string }` config objects; other shapes yield a
 * `TYPE_MISMATCH` error with the default.
 *
 * @param value - Raw stored feature value.
 * @param defaultValue - Caller-provided default.
 * @returns String resolution details.
 */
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

/**
 * Converts a stored feature value into number resolution details, accepting
 * finite numbers and `{ value: number }` config objects; other shapes yield a
 * `TYPE_MISMATCH` error with the default.
 *
 * @param value - Raw stored feature value.
 * @param defaultValue - Caller-provided default.
 * @returns Numeric resolution details.
 */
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

/**
 * Converts a stored feature value into object resolution details, accepting
 * objects and boolean aliases; other shapes yield a `TYPE_MISMATCH` error.
 *
 * @param value - Raw stored feature value.
 * @param defaultValue - Caller-provided default.
 * @returns Object resolution details.
 */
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

/**
 * Wraps a raw stored value in `STATIC` resolution details.
 *
 * @param value - Raw stored value.
 * @returns Raw resolution details.
 */
export function rawDetails(value: unknown): ResolutionDetails<unknown> {
  return { value, reason: "STATIC" };
}

/**
 * Resolves all four typed evaluations plus the raw extension from one lookup
 * function. Used by the environment/repository/composite/manifest providers.
 *
 * @param metadataName - Provider name reported in metadata.
 * @param lookup - Lookup returning whether a key exists and its raw value.
 * @returns A complete feature-flag provider backed by the lookup.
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
