import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
} from "../openfeature/types";
import { gatedProvider, ProviderDelegate } from "./composition";

export interface AccountGateRule {
  plans?: string[];
  config?: Record<string, JsonValue>;
}

export interface AccountGateProviderOptions {
  rules?: Record<string, AccountGateRule>;
}

function accountFor(context: EvaluationContext): {
  plan?: string;
  config?: Record<string, JsonValue>;
} {
  const account = context.account as
    | { plan?: string; config?: Record<string, JsonValue> }
    | undefined;
  return {
    plan: account?.plan,
    config: account?.config ?? {},
  };
}

function configMatches(
  required: Record<string, JsonValue>,
  actual: Record<string, JsonValue>
): boolean {
  return Object.entries(required).every(([key, expected]) => {
    const value = actual[key];
    if (Array.isArray(expected)) {
      return Array.isArray(value)
        ? expected.some((entry) => value.includes(entry))
        : expected.includes(value as JsonValue);
    }
    return JSON.stringify(value) === JSON.stringify(expected);
  });
}

/** @summary Account plan/config composition provider. */
export class AccountGateProvider extends ProviderDelegate {
  constructor(
    base: FeatureFlagProvider,
    options: AccountGateProviderOptions = {}
  ) {
    const rules = options.rules ?? {};
    super(
      gatedProvider("decaf-account-gate", base, (key, context) => {
        const rule = rules[key];
        if (!rule) return true;
        const account = accountFor(context);
        const checks: boolean[] = [];
        if (rule.plans?.length) {
          checks.push(!!account.plan && rule.plans.includes(account.plan));
        }
        if (rule.config && Object.keys(rule.config).length) {
          checks.push(configMatches(rule.config, account.config ?? {}));
        }
        return checks.every(Boolean);
      })
    );
  }
}
