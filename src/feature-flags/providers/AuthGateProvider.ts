import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
} from "../openfeature/types";
import { gatedProvider, ProviderDelegate } from "./composition";

export interface AuthGateRule {
  roles?: string[];
  claims?: Record<string, JsonValue>;
  match?: "any" | "all";
}

export interface AuthGateProviderOptions {
  rules?: Record<string, AuthGateRule>;
  roles?: string[];
  claims?: Record<string, JsonValue>;
}

function userRoles(context: EvaluationContext): string[] {
  const roles = (context.user as { roles?: unknown } | undefined)?.roles;
  return Array.isArray(roles) ? roles.map(String) : [];
}

function claimsFor(context: EvaluationContext): Record<string, JsonValue> {
  const user = context.user as Record<string, JsonValue | undefined> | undefined;
  const explicit = context.claims as Record<string, JsonValue> | undefined;
  return { ...(user ?? {}), ...(explicit ?? {}) } as Record<string, JsonValue>;
}

function claimsMatch(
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

/**
 * @summary Auth roles/claims composition provider.
 * @description Roles/claims are read from the OpenFeature evaluation context; a
 * rule that does not match disables the flag with reason `DISABLED`.
 */
export class AuthGateProvider extends ProviderDelegate {
  constructor(base: FeatureFlagProvider, options: AuthGateProviderOptions = {}) {
    const rules = options.rules ?? {};
    const globalRule: AuthGateRule = {
      roles: options.roles,
      claims: options.claims,
    };
    super(
      gatedProvider("decaf-auth-gate", base, (key, context) => {
        const rule = rules[key] ?? globalRule;
        const roles = userRoles(context);
        const claims = claimsFor(context);
        const checks: boolean[] = [];
        if (rule.roles?.length) {
          checks.push(
            rule.match === "all"
              ? rule.roles.every((role) => roles.includes(role))
              : rule.roles.some((role) => roles.includes(role))
          );
        }
        if (rule.claims && Object.keys(rule.claims).length) {
          checks.push(claimsMatch(rule.claims, claims));
        }
        return checks.length === 0 || checks.every(Boolean);
      })
    );
  }
}
