import { Metadata } from "@decaf-ts/decoration";
import {
  FeatureFlagConfig,
  FeatureFlagAccessSubjectType,
  FeatureFlagMatchMode,
  FeatureFlagRegistry,
  FeatureFlagRule,
  FeatureFlagValue,
} from "./types";
import type {
  EvaluationContext,
  FeatureFlagClient,
} from "./openfeature/types";

export function normalizeFeatureName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  if (/^[a-z][a-zA-Z0-9]*$/.test(trimmed)) return trimmed;
  const camelized = trimmed
    .toLowerCase()
    .replace(/[_\-\s]+/g, " ")
    .split(" ")
    .filter(Boolean);
  if (camelized.length === 0) return trimmed;
  const [head, ...tail] = camelized;
  return [
    head,
    ...tail.map((segment) =>
      segment ? segment.charAt(0).toUpperCase() + segment.slice(1) : segment
    ),
  ]
    .join("")
    .replace(/[^a-zA-Z0-9]/g, "");
}

export function parseRuntimeValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeObjectKey(key: string): string {
  if (!key) return key;
  if (/^[a-z][a-zA-Z0-9]*$/.test(key)) return key;
  const normalized = key
    .replace(/[\s-]+/g, "_")
    .split("_")
    .filter(Boolean);
  if (normalized.length === 0) return key;
  const [head, ...tail] = normalized;
  return [
    head.toLowerCase(),
    ...tail.map(
      (segment) =>
        segment.charAt(0).toUpperCase() + segment.slice(1).toLowerCase()
    ),
  ].join("");
}

export function normalizeFeatureConfig(
  value: unknown
): FeatureFlagValue | undefined {
  if (typeof value === "undefined") return undefined;
  if (value === true) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return parseRuntimeValue(value) as FeatureFlagValue;
  }

  const result: FeatureFlagConfig = {};
  Object.entries(value as Record<string, unknown>).forEach(([key, raw]) => {
    const normalizedKey = normalizeObjectKey(key);
    if (typeof raw !== "undefined") {
      result[normalizedKey] = normalizeFeatureConfig(raw) ?? raw;
    }
  });
  return result;
}

export function normalizeFeatureRegistry(
  value: unknown
): FeatureFlagRegistry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.entries(value as Record<string, unknown>).reduce(
    (acc, [key, raw]) => {
      const normalizedKey = normalizeFeatureName(key);
      const normalizedValue = normalizeFeatureConfig(raw);
      if (typeof normalizedValue !== "undefined") {
        acc[normalizedKey] = normalizedValue;
      }
      return acc;
    },
    {} as FeatureFlagRegistry
  );
}

const FALSE_STRINGS = new Set(["false", "0", "off", "no", "disabled"]);

function coerceEnabled(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (FALSE_STRINGS.has(normalized)) return false;
  }
  return undefined;
}

/**
 * @summary Normalizes any persisted/environment feature-flag value to a boolean.
 * @description A config object without an explicit `enabled` is present and thus
 * enabled; an explicit false (including the string `"false"` and `0`) disables
 * it; a missing value is disabled. This is the single truthiness path used by
 * every provider and by the legacy helpers.
 */
export function featureFlagValueToBoolean(
  value: FeatureFlagValue | undefined
): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;

  if (typeof value === "object" && !Array.isArray(value)) {
    const config = value as FeatureFlagConfig;
    const explicit = coerceEnabled(config.enabled);
    return explicit ?? true;
  }

  const parsed = parseRuntimeValue(value);
  return coerceEnabled(parsed) ?? Boolean(parsed);
}

export function isFeatureFlagEnabled(
  value: FeatureFlagValue | undefined
): boolean {
  return featureFlagValueToBoolean(value);
}

/** Deep-clones a registry config so callers cannot mutate a cached snapshot. */
export function cloneFeatureRegistry(
  registry: FeatureFlagRegistry
): FeatureFlagRegistry {
  const cloneValue = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((entry) => cloneValue(entry));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>
    )) {
      out[key] = cloneValue(entry);
    }
    return out;
  };
  const result: FeatureFlagRegistry = {};
  for (const [key, value] of Object.entries(registry ?? {})) {
    result[key] = cloneValue(value) as FeatureFlagValue;
  }
  return result;
}

/**
 * @summary Reads an environment registry preserving the raw keys.
 * @description Provider/OpenFeature keys are opaque; this reader must not
 * camelize keys such as `billing.v2`. Legacy normalized lookups are still
 * available through `normalizeFeatureRegistry`.
 */
export function readRawFeatureRegistry(value: unknown): FeatureFlagRegistry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.entries(value as Record<string, unknown>).reduce(
    (acc, [key, raw]) => {
      const normalizedValue = normalizeFeatureConfig(raw);
      if (typeof normalizedValue !== "undefined") {
        acc[key] = normalizedValue;
      }
      return acc;
    },
    {} as FeatureFlagRegistry
  );
}

export function isFeatureFlagEnabledByName(
  registry: FeatureFlagRegistry | undefined,
  featureName: string
): boolean {
  return isFeatureFlagEnabled(registry?.[normalizeFeatureName(featureName)]);
}

export function normalizeFeatureRule(
  features: string[],
  match: FeatureFlagMatchMode = "any"
): FeatureFlagRule {
  return {
    features: [...new Set(features.map(normalizeFeatureName).filter(Boolean))],
    match,
  };
}

/**
 * @summary Normalizes decorator keys without mangling provider keys.
 * @description OpenFeature keys are opaque; `billing.v2` must stay
 * `billing.v2`. Only empty keys are dropped and duplicates are removed.
 */
export function normalizeRawFeatureRule(
  features: string[],
  match: FeatureFlagMatchMode = "any"
): FeatureFlagRule {
  return {
    features: [
      ...new Set(
        features.map((feature) => feature.trim()).filter(Boolean)
      ),
    ],
    match,
  };
}

const COMPOSED_RULES = Symbol.for("decaf.feature-flags.composed-rules");

/**
 * @summary Composes stacked decorator rules with AND semantics.
 * @description Every applied decorator keeps its own `match` semantics; the
 * result is a rule whose enumerable `features`/`match` fields describe the
 * union for introspection while a non-enumerable `rules` field preserves the
 * individual rules for evaluation.
 */
export function composeFeatureRules(
  existing: FeatureFlagRule | undefined,
  incoming: FeatureFlagRule
): FeatureFlagRule {
  if (!existing) return incoming;
  if (existing.features.length === 0) return incoming;
  if (incoming.features.length === 0) return existing;

  const rules = [...featureRuleList(existing), incoming];
  const features = [
    ...new Set(rules.flatMap((rule) => rule.features)),
  ];
  const composed: FeatureFlagRule = {
    features,
    match: "all",
  };
  Object.defineProperty(composed, COMPOSED_RULES, {
    value: rules,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return composed;
}

/** Returns the individual rules of a composed rule, or the rule itself. */
export function featureRuleList(rule: FeatureFlagRule): FeatureFlagRule[] {
  const composed = (rule as FeatureFlagRule & {
    [COMPOSED_RULES]?: FeatureFlagRule[];
  })[COMPOSED_RULES];
  return Array.isArray(composed) && composed.length ? composed : [rule];
}

/**
 * @summary Evaluates a rule through the standard client surface.
 * @description This is a convenience helper, not a second evaluator: every key
 * goes through `client.getBooleanValue` (and therefore the configured provider
 * chain). The predicate is safe to call from render/route/boot boundaries.
 */
export function ruleMatches(
  client: FeatureFlagClient,
  rule: FeatureFlagRule | undefined,
  context: EvaluationContext | undefined,
  defaultValue = false
): boolean {
  if (!rule || rule.features.length === 0) return true;
  return featureRuleList(rule).every((entry) => {
    if (entry.features.length === 0) return true;
    const values = entry.features.map((key) =>
      client.getBooleanValue(key, defaultValue, context)
    );
    return entry.match === "all" ? values.every(Boolean) : values.some(Boolean);
  });
}

export function isFeatureRuleSatisfied(
  rule: FeatureFlagRule | undefined,
  registry: FeatureFlagRegistry | undefined
): boolean {
  if (!rule || rule.features.length === 0) return true;
  const enabled = rule.features.filter((feature) =>
    isFeatureFlagEnabledByName(registry, feature)
  );
  if (rule.match === "all") return enabled.length === rule.features.length;
  return enabled.length > 0;
}

export function isFeatureRuleBlocked(
  rule: FeatureFlagRule | undefined,
  registry: FeatureFlagRegistry | undefined
): boolean {
  if (!rule || rule.features.length === 0) return false;
  return rule.features.some((feature) => isFeatureFlagEnabledByName(registry, feature));
}

export function readMetadata<T = unknown>(
  target: object,
  key: string
): T | undefined {
  return Metadata.get(target as any, key) as T | undefined;
}

export function normalizeFeatureSubjectType(
  subjectType: FeatureFlagAccessSubjectType | string
): FeatureFlagAccessSubjectType {
  return subjectType.trim().toLowerCase() as FeatureFlagAccessSubjectType;
}

export function normalizeFeatureSubjectKey(subjectKey: string): string {
  return subjectKey.trim();
}
