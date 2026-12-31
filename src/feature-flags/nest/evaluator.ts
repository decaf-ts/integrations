/**
 * @module integrations/feature-flags/nest/evaluator
 * @summary NestJS route-gate evaluator backed by feature-flag boolean evaluation.
 */
import type {
  RouteGateContext,
  RouteGateEvaluator,
  RouteGateMetadata,
} from "@decaf-ts/for-http/server";
import { FeatureFlagRuntime } from "../engine/FeatureFlagRuntime";
import { elapsedMs, featureFlagMetrics, nowMs } from "../metrics";
import type { EvaluationContext } from "../openfeature/types";

/** Minimal client surface required to evaluate route-gate flags. */
export type FeatureFlagRouteGateClient = {
  /** Synchronously evaluates a boolean flag for an optional context. */
  getBooleanValue: (
    key: string,
    defaultValue?: boolean,
    context?: unknown
  ) => boolean;
};

/** A route-gate client or a getter returning the current client. */
export type FeatureFlagRouteGateClientSource =
  | FeatureFlagRouteGateClient
  | (() => FeatureFlagRouteGateClient);

function isPlainEvaluationContext(
  value: unknown
): value is EvaluationContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Creates a route-gate evaluator that resolves gate keys through a feature-flag
 * client, respecting `any`/`all` match mode. Missing providers, evaluation
 * errors, and disabled gates fail closed, and denials are recorded in metrics.
 *
 * @param client - Optional client or getter; defaults to the active runtime client.
 * @returns A `for-http` route-gate evaluator for NestJS controllers.
 */
export function createFeatureFlagRouteGateEvaluator(
  client?: FeatureFlagRouteGateClientSource
): RouteGateEvaluator {
  return (gate: RouteGateMetadata, context: RouteGateContext) => {
    if (!gate.keys?.length) return true;
    const startedAt = nowMs();
    const keys = [...gate.keys];
    const match: "any" | "all" = gate.match === "all" ? "all" : "any";
    const status = gate.hideAs ?? 404;
    let provider: string | undefined;
    try {
      const active =
        typeof client === "function"
          ? client()
          : client ?? FeatureFlagRuntime.client();
      provider = (active as { metadata?: { name?: string } } | undefined)
        ?.metadata?.name;
      if (!active || typeof active.getBooleanValue !== "function") {
        featureFlagMetrics.recordRouteGateDenial({
          keys,
          match,
          reason: "unavailable",
          errorCode: "PROVIDER_NOT_READY",
          status,
          provider,
          framework: "nest",
          latencyMs: elapsedMs(startedAt),
        });
        return false;
      }
      const evaluationContext = isPlainEvaluationContext(context.context)
        ? context.context
        : undefined;
      const detailed = active as unknown as {
        getBooleanDetails?: (
          key: string,
          defaultValue: boolean,
          evaluationContext?: unknown
        ) => {
          value?: boolean;
          reason?: string;
          errorCode?: string;
        };
      };
      const evaluations = keys.map((key) => {
        if (typeof detailed.getBooleanDetails === "function") {
          const details = detailed.getBooleanDetails(
            key,
            false,
            evaluationContext
          );
          return {
            key,
            value: Boolean(details?.value),
            reason: details?.reason,
            errorCode: details?.errorCode,
          };
        }
        return {
          key,
          value: Boolean(active.getBooleanValue(key, false, evaluationContext)),
        };
      });
      const values = evaluations.map((entry) => entry.value);
      const allowed = match === "all" ? values.every(Boolean) : values.some(Boolean);
      if (!allowed) {
        const failed =
          evaluations.find((entry) => !entry.value) ?? evaluations[0];
        featureFlagMetrics.recordRouteGateDenial({
          keys,
          match,
          reason: failed?.reason ?? "disabled",
          errorCode: failed?.errorCode,
          status,
          provider,
          framework: "nest",
          latencyMs: elapsedMs(startedAt),
        });
      }
      return allowed;
    } catch {
      featureFlagMetrics.recordRouteGateDenial({
        keys,
        match,
        reason: "error",
        errorCode: "GENERAL",
        status,
        provider,
        framework: "nest",
        latencyMs: elapsedMs(startedAt),
      });
      return false;
    }
  };
}
