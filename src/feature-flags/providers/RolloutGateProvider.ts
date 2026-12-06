import type { FeatureFlagProvider } from "../openfeature/types";
import { gatedProvider, ProviderDelegate } from "./composition";

export interface RolloutRule {
  percentage: number;
  salt?: string;
}

export interface RolloutGateProviderOptions {
  rollouts?: Record<string, RolloutRule>;
}

/** FNV-1a — stable across processes and runtimes. */
function hash(value: string): number {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 0x01000193);
  }
  return result >>> 0;
}

function bucket(value: string): number {
  return (hash(value) % 10000) / 100;
}

/**
 * @summary Deterministic percentage rollout composition provider.
 * @description The same `targetingKey` always lands in the same bucket. A
 * missing targeting key fails closed for a flag with a rollout rule.
 */
export class RolloutGateProvider extends ProviderDelegate {
  constructor(base: FeatureFlagProvider, options: RolloutGateProviderOptions = {}) {
    const rollouts = options.rollouts ?? {};
    super(
      gatedProvider("decaf-rollout-gate", base, (key, context) => {
        const rule = rollouts[key];
        if (!rule) return true;
        const percentage = Math.max(0, Math.min(100, rule.percentage));
        if (percentage >= 100) return true;
        if (percentage <= 0) return false;
        const targetingKey = context.targetingKey;
        if (!targetingKey) return false;
        return bucket(`${rule.salt ?? key}:${targetingKey}`) < percentage;
      })
    );
  }
}
