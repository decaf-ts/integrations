import type { Constructor } from "@decaf-ts/decoration";
import {
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_SERVICE_KEY,
} from "./constants";
import { FeatureFlagRuntime } from "./engine/FeatureFlagRuntime";
import type {
  EvaluationContext,
  FeatureFlagClient,
} from "./openfeature/types";
import type { FeatureFlagRule } from "./types";
import { ruleMatches } from "./utils";
import { getFeatureGateMetadata } from "./decorators";

/** Structurally matches `core`'s `ServiceBootFilter` without importing it. */
export type FeatureFlagBootFilter = (
  ctor: Constructor<any>,
  key: string
) => boolean | Promise<boolean>;

function gateFor(ctor: object): FeatureFlagRule | undefined {
  return (
    getFeatureGateMetadata(ctor, FEATURE_FLAG_SERVICE_KEY) ??
    getFeatureGateMetadata(ctor, FEATURE_FLAG_MODEL_KEY)
  );
}

/**
 * @summary `core.Service.boot`-compatible feature-flag filter.
 * @description A service/model class with no feature gate always boots; a gated
 * class boots only when its rule matches. The client defaults to the active
 * runtime client (environment-backed when not configured).
 */
export function featureFlagBootFilter(
  client?: FeatureFlagClient,
  context?: EvaluationContext
): FeatureFlagBootFilter {
  return (ctor) => {
    const rule = gateFor(ctor);
    if (!rule) return true;
    return ruleMatches(client ?? FeatureFlagRuntime.client(), rule, context);
  };
}
