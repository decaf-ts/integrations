import type { FeatureFlagProvider } from "../openfeature/types";
import { gatedProvider, ProviderDelegate } from "./composition";

export interface PrerequisiteGateProviderOptions {
  prerequisites?: Record<string, string[]>;
}

/**
 * @summary Prerequisite graph composition provider.
 * @description A flag is disabled when any prerequisite (transitively) is off.
 * Cycles are resolved fail-closed without hanging.
 */
export class PrerequisiteGateProvider extends ProviderDelegate {
  constructor(
    private readonly baseProvider: FeatureFlagProvider,
    options: PrerequisiteGateProviderOptions = {}
  ) {
    const graph = options.prerequisites ?? {};
    super(
      gatedProvider("decaf-prerequisite-gate", baseProvider, async (key, context) => {
        const visiting = new Set<string>();
        const evaluate = async (current: string): Promise<boolean> => {
          if (visiting.has(current)) return false;
          visiting.add(current);
          const prerequisites = graph[current] ?? [];
          for (const prerequisite of prerequisites) {
            if (prerequisite === key) return false;
            const details = await baseProvider.resolveBooleanEvaluation(
              prerequisite,
              false,
              context
            );
            if (!details.value) return false;
            if (!(await evaluate(prerequisite))) return false;
          }
          visiting.delete(current);
          return true;
        };
        return evaluate(key);
      })
    );
  }
}
