import type {
  EvaluationContext,
  FeatureFlagProvider,
} from "../openfeature/types";
import type { FeatureFlagAccessSubjectType } from "../types";
import { gatedProvider, ProviderDelegate } from "./composition";

export interface FeatureFlagAccessChecker {
  isGranted(
    featureKey: string,
    subject: {
      subjectType: FeatureFlagAccessSubjectType | string;
      subjectKey: string;
      context: EvaluationContext;
    }
  ): boolean | Promise<boolean>;
}

export interface AccessGateProviderOptions {
  subjectType?: FeatureFlagAccessSubjectType | string;
  subjectKey?: (context: EvaluationContext) => string | undefined;
}

function defaultSubjectKey(context: EvaluationContext): string | undefined {
  const user = context.user as { id?: string } | undefined;
  const account = context.account as { id?: string } | undefined;
  return user?.id ?? account?.id ?? context.targetingKey;
}

/**
 * @summary Access-row composition provider.
 * @description The base value must be enabled and an access row must grant the
 * feature to the request subject. A missing subject fails closed.
 */
export class AccessGateProvider extends ProviderDelegate {
  constructor(
    base: FeatureFlagProvider,
    access: FeatureFlagAccessChecker,
    options: AccessGateProviderOptions = {}
  ) {
    const subjectType = options.subjectType ?? "user";
    const subjectKey = options.subjectKey ?? defaultSubjectKey;
    super(
      gatedProvider("decaf-access-gate", base, (key, context) => {
        const subject = subjectKey(context);
        if (!subject) return false;
        return access.isGranted(key, {
          subjectType,
          subjectKey: subject,
          context,
        });
      })
    );
  }
}
