import {
  Metadata,
  metadata,
  methodMetadata,
  propMetadata,
} from "@decaf-ts/decoration";
import { PersistenceKeys } from "@decaf-ts/core";
import { Injectables } from "@decaf-ts/injectable-decorators";
import { BlockOperationIf } from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import {
  appendRouteGate,
  applyRouteGateExtension,
  ServerKeys,
  type RouteGateMetadata,
  type RouteGatePhase,
  type RouteGateSource,
} from "@decaf-ts/for-http/server";
import {
  FEATURE_FLAG_AUTH_KEY,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_HIDE_KEY,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_RENDER_KEY,
  FEATURE_FLAG_SERVICE_KEY,
} from "./constants";
import { FeatureFlagRuntime } from "./engine/FeatureFlagRuntime";
import type {
  EvaluationContext,
  FeatureFlagClient,
} from "./openfeature/types";
import type {
  FeatureFlagOptions,
  FeatureFlagRule,
  FeatureFlagRuleOptions,
} from "./types";
import {
  composeFeatureRules,
  normalizeFeatureRule,
  normalizeRawFeatureRule,
  isFeatureRuleBlocked,
  isFeatureRuleSatisfied,
  readMetadata,
  ruleMatches,
} from "./utils";

type FeatureDecoratorKey =
  | typeof FEATURE_FLAG_MODEL_KEY
  | typeof FEATURE_FLAG_SERVICE_KEY
  | typeof FEATURE_FLAG_AUTH_KEY
  | typeof FEATURE_FLAG_BLOCK_KEY
  | typeof FEATURE_FLAG_RENDER_KEY
  | typeof FEATURE_FLAG_HIDE_KEY;

/* -------------------------------------------------------------------------- */
/* Legacy decorator helpers (kept for backward compatibility)                 */
/* -------------------------------------------------------------------------- */

function featureMetadataKey(
  key: FeatureDecoratorKey,
  propertyKey?: string | symbol
): string {
  return typeof propertyKey === "undefined"
    ? key
    : Metadata.key(key, propertyKey.toString());
}

function applyFeatureDecorator(
  key: FeatureDecoratorKey,
  features: string[],
  match: FeatureFlagRule["match"] = "any"
) {
  const rule = normalizeFeatureRule(features, match);
  return function featureDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    if (typeof propertyKey === "undefined") {
      return metadata(key, rule)(target);
    }
    const scopedKey = featureMetadataKey(key, propertyKey);
    if (descriptor) {
      return methodMetadata(scopedKey, rule)(target, propertyKey, descriptor);
    }
    return propMetadata(scopedKey, rule)(target, propertyKey);
  };
}

/* -------------------------------------------------------------------------- */
/* Target-aware @featureFlag                                                  */
/* -------------------------------------------------------------------------- */

export type FeatureFlagUiContext = {
  target?: object;
  property?: string;
  operation?: string;
  namespaces?: ReadonlySet<string>;
  globalProps?: Record<string, any>;
};

type UIVisibilityGate = {
  id: string;
  kind: "show" | "hide";
  predicate: (context: FeatureFlagUiContext) => boolean;
};

function uiOwner(target: any): any {
  return typeof target === "function" ? target : target?.constructor ?? target;
}

function uiGateKey(propertyKey?: string | symbol): string {
  return typeof propertyKey === "undefined"
    ? Metadata.key("ui", "visibility-gates")
    : Metadata.key(
        "ui",
        "properties",
        propertyKey.toString(),
        "visibility-gates"
      );
}

function appendUiGate(
  target: any,
  gate: UIVisibilityGate,
  propertyKey?: string | symbol
): void {
  const owner = uiOwner(target);
  const key = uiGateKey(propertyKey);
  const existing =
    (Metadata.get(owner, key) as UIVisibilityGate[] | undefined) ?? [];
  if (existing.some((entry) => entry.id === gate.id && entry.kind === gate.kind)) {
    return;
  }
  Metadata.set(owner, key, [...existing, gate]);
}

function evaluationContext(
  context?: FeatureFlagUiContext
): EvaluationContext | undefined {
  const fromProps = context?.globalProps;
  return (fromProps?.evaluationContext ??
    fromProps?.featureFlagContext ??
    FeatureFlagRuntime.context()) as EvaluationContext | undefined;
}

function featurePredicate(
  rule: FeatureFlagRule,
  options: FeatureFlagOptions,
  kind: "show" | "hide"
): (context: FeatureFlagUiContext) => boolean {
  return (context) => {
    const matched = ruleMatches(
      FeatureFlagRuntime.client(),
      rule,
      evaluationContext(context),
      options.defaultValue ?? false
    );
    return kind === "show" ? matched : !matched;
  };
}

function uiGateId(rule: FeatureFlagRule, kind: "show" | "hide"): string {
  return `featureFlag:${kind}:${rule.features.slice().sort().join(",")}:${
    rule.match ?? "any"
  }`;
}

/**
 * Resolves the UI gate effect selector from the decorator options
 * (contract 6.5 — render-only): every feature-flag emitter writes a render
 * gate (`"show"`). `{ ui: "hide" }` is deprecated and also maps to render.
 */
function uiGateKind(_options: FeatureFlagOptions): "show" | "hide" {
  return "show";
}

function addUiGate(
  target: any,
  rule: FeatureFlagRule,
  options: FeatureFlagOptions,
  kind: "show" | "hide",
  propertyKey?: string | symbol
): void {
  appendUiGate(
    target,
    {
      id: uiGateId(rule, kind),
      kind,
      predicate: featurePredicate(rule, options, kind),
    },
    propertyKey
  );
}

function appendRuleMetadata(
  target: any,
  key: FeatureDecoratorKey | string,
  rule: FeatureFlagRule
): void {
  const owner = uiOwner(target);
  const existing = Metadata.get(owner, key) as FeatureFlagRule | undefined;
  Metadata.set(owner, key, composeFeatureRules(existing, rule));
}

function isServiceCtor(ctor: any): boolean {
  const services = (
    Injectables as unknown as {
      services?: () => Record<string, unknown>;
    }
  ).services?.();
  return !!services && Object.values(services).includes(ctor);
}

function isModelCtor(ctor: any): boolean {
  if (typeof ctor !== "function") return false;
  return (
    !!Metadata.get(ctor, PersistenceKeys.TABLE) ||
    !!(ctor.prototype && ctor.prototype instanceof Model)
  );
}

function hasRouteMetadata(owner: any, propertyKey: string | symbol): boolean {
  if (!owner) return false;
  const key = propertyKey.toString();
  return (
    !!Metadata.get(owner, Metadata.key(ServerKeys.ROUTE, key)) ||
    !!Metadata.get(owner, Metadata.key(PersistenceKeys.QUERY, key))
  );
}

function routePhaseFor(
  options: FeatureFlagOptions,
  fallback: RouteGatePhase
): RouteGatePhase {
  if (options.routePhase) return options.routePhase;
  if (options.phase) return options.phase;
  if (options.routes === "bootstrap" || options.routes === true) {
    return "bootstrap";
  }
  if (options.routes === "request") return "request";
  return fallback;
}

function appendFeatureRouteGate(
  target: any,
  rule: FeatureFlagRule,
  options: FeatureFlagRuleOptions,
  source: RouteGateSource,
  propertyKey?: string | symbol
): void {
  const phase = routePhaseFor(options, "request");
  const gate: RouteGateMetadata = {
    keys: rule.features,
    match: rule.match ?? "any",
    phase,
    hideAs: options.hideAs ?? 404,
    source,
    ...(options.operations ? { operations: options.operations } : {}),
  };
  appendRouteGate(target, gate, propertyKey);
}

function applyBlockGate(
  target: any,
  rule: FeatureFlagRule,
  options: FeatureFlagOptions
): void {
  BlockOperationIf(
    () =>
      !ruleMatches(
        FeatureFlagRuntime.client(),
        rule,
        FeatureFlagRuntime.context(),
        options.defaultValue ?? false
      )
  )(target);
}

function registerRuleKeys(rule: FeatureFlagRule): void {
  FeatureFlagRuntime.register(...rule.features);
}

function normalizeFeatureFlagArgs(
  optionsOrKey: FeatureFlagOptions | string | undefined,
  rest: string[]
): { options: FeatureFlagOptions; features: string[] } {
  if (typeof optionsOrKey === "string") {
    return { options: {}, features: [optionsOrKey, ...rest] };
  }
  return {
    options: optionsOrKey ?? {},
    features: rest,
  };
}

export function featureFlag(
  ...args: any[]
): ClassDecorator & PropertyDecorator & MethodDecorator {
  const { options, features } = normalizeFeatureFlagArgs(args[0], args.slice(1));
  const rule = normalizeRawFeatureRule(features, options.match ?? "any");
  registerRuleKeys(rule);

  return function featureFlagDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    const isMember = typeof propertyKey !== "undefined";

    if (isMember) {
      if (descriptor) {
        const owner = uiOwner(target);
        if (
          options.routes !== "none" &&
          options.routes !== false &&
          (hasRouteMetadata(owner, propertyKey) || !isModelCtor(owner))
        ) {
          appendFeatureRouteGate(
            target,
            rule,
            options,
            hasRouteMetadata(owner, propertyKey) ? "repository" : "method",
            propertyKey
          );
        } else {
          addUiGate(target, rule, options, uiGateKind(options), propertyKey);
        }
      } else {
        addUiGate(target, rule, options, uiGateKind(options), propertyKey);
      }
      return applyRouteGateExtension(
      target,
      propertyKey,
      descriptor,
      rule,
      options
    );
    }

    if (options.service !== false) {
      appendRuleMetadata(target, FEATURE_FLAG_SERVICE_KEY, rule);
    }
    if (isServiceCtor(target)) {
      appendRuleMetadata(target, FEATURE_FLAG_MODEL_KEY, rule);
    } else if (isModelCtor(target)) {
      appendRuleMetadata(target, FEATURE_FLAG_MODEL_KEY, rule);
      appendRuleMetadata(target, FEATURE_FLAG_BLOCK_KEY, rule);
      const uiMode = options.ui ?? "class";
      if (uiMode !== "none" && uiMode !== false) {
        addUiGate(target, rule, options, uiGateKind(options));
      }
      if (options.routes === "request") {
        appendFeatureRouteGate(target, rule, options, "model");
      } else if (options.routes !== "none" && options.routes !== false) {
        applyBlockGate(target, rule, options);
      }
    } else if (options.routes !== "none" && options.routes !== false) {
      appendFeatureRouteGate(target, rule, options, "controller");
    }

    return applyRouteGateExtension(
      target,
      propertyKey,
      descriptor,
      rule,
      options
    );
  };
}

/* -------------------------------------------------------------------------- */
/* Overrides                                                                  */
/* -------------------------------------------------------------------------- */

export function featureRoute(
  ...args: any[]
): ClassDecorator & MethodDecorator {
  const { options, features } = normalizeFeatureFlagArgs(args[0], args.slice(1));
  const rule = normalizeRawFeatureRule(features, options.match ?? "any");
  registerRuleKeys(rule);
  return function featureRouteDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    const source: RouteGateSource =
      typeof propertyKey === "undefined"
        ? "controller"
        : hasRouteMetadata(uiOwner(target), propertyKey)
          ? "repository"
          : "method";
    appendFeatureRouteGate(target, rule, options, source, propertyKey);
    return applyRouteGateExtension(
      target,
      propertyKey,
      descriptor,
      rule,
      options
    );
  };
}

export function featureService(
  ...features: string[]
): ClassDecorator & PropertyDecorator & MethodDecorator {
  const rule = normalizeRawFeatureRule(features);
  registerRuleKeys(rule);
  return function featureServiceDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    appendRuleMetadata(target, FEATURE_FLAG_SERVICE_KEY, rule);
    return applyRouteGateExtension(target, propertyKey, descriptor, rule);
  };
}

export function featureRender(
  ...features: string[]
): ClassDecorator & PropertyDecorator & MethodDecorator {
  const rule = normalizeRawFeatureRule(features);
  registerRuleKeys(rule);
  return function featureRenderDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    addUiGate(target, rule, {}, "show", propertyKey);
    const legacy = applyFeatureDecorator(
      FEATURE_FLAG_RENDER_KEY,
      features
    );
    legacy(target, propertyKey, descriptor);
    return applyRouteGateExtension(target, propertyKey, descriptor, rule);
  };
}

export function featureHide(
  ...features: string[]
): ClassDecorator & PropertyDecorator & MethodDecorator {
  const rule = normalizeRawFeatureRule(features);
  registerRuleKeys(rule);
  return function featureHideDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    // Contract 6.5 — render-only: `featureHide` is a deprecated compatibility
    // alias of render-remove, so it emits a render gate (`"show"`), never a
    // DOM-level hide gate.
    addUiGate(target, rule, {}, "show", propertyKey);
    const legacy = applyFeatureDecorator(FEATURE_FLAG_HIDE_KEY, features);
    legacy(target, propertyKey, descriptor);
    return applyRouteGateExtension(target, propertyKey, descriptor, rule);
  };
}

export function featureAuth(
  ...features: string[]
): ClassDecorator & PropertyDecorator & MethodDecorator {
  const rule = normalizeRawFeatureRule(features);
  registerRuleKeys(rule);
  return function featureAuthDecorator(
    target: any,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor
  ) {
    const legacy = applyFeatureDecorator(FEATURE_FLAG_AUTH_KEY, features);
    legacy(target, propertyKey, descriptor);
    return applyRouteGateExtension(target, propertyKey, descriptor, rule);
  };
}

/* -------------------------------------------------------------------------- */
/* Deprecated aliases                                                         */
/* -------------------------------------------------------------------------- */

/** @deprecated Use {@link featureFlag}. */
export function featureFlags(...features: string[]) {
  return applyFeatureDecorator(FEATURE_FLAG_MODEL_KEY, features);
}

/** @deprecated Use {@link featureRender}. */
export function renderIfFeature(...features: string[]) {
  return featureRender(...features);
}

/** @deprecated Use {@link featureHide}. */
export function hideOnFeature(...features: string[]) {
  return featureHide(...features);
}

/** @deprecated Use {@link featureFlag} with `routes: "bootstrap"`. */
export function blockFeatureOperations(...features: string[]) {
  return applyFeatureDecorator(FEATURE_FLAG_BLOCK_KEY, features);
}

/* -------------------------------------------------------------------------- */
/* Legacy read helpers                                                        */
/* -------------------------------------------------------------------------- */

export function getFeatureGateMetadata(
  target: object,
  key:
    | typeof FEATURE_FLAG_MODEL_KEY
    | typeof FEATURE_FLAG_SERVICE_KEY
    | typeof FEATURE_FLAG_AUTH_KEY
    | typeof FEATURE_FLAG_BLOCK_KEY
    | typeof FEATURE_FLAG_RENDER_KEY
    | typeof FEATURE_FLAG_HIDE_KEY,
  propertyKey?: string | symbol
): FeatureFlagRule | undefined {
  return readMetadata<FeatureFlagRule>(
    target,
    featureMetadataKey(key, propertyKey)
  );
}

export function shouldExposeForFeatures(
  target: object,
  enabledFeatures: Record<string, unknown>,
  key:
    | typeof FEATURE_FLAG_MODEL_KEY
    | typeof FEATURE_FLAG_SERVICE_KEY
    | typeof FEATURE_FLAG_AUTH_KEY
    | typeof FEATURE_FLAG_BLOCK_KEY
    | typeof FEATURE_FLAG_RENDER_KEY
    | typeof FEATURE_FLAG_HIDE_KEY,
  propertyKey?: string | symbol
) {
  const rule = getFeatureGateMetadata(target, key, propertyKey);
  return isFeatureRuleSatisfied(rule, enabledFeatures as any);
}

export function shouldHideForFeatures(
  target: object,
  enabledFeatures: Record<string, unknown>,
  key:
    | typeof FEATURE_FLAG_MODEL_KEY
    | typeof FEATURE_FLAG_SERVICE_KEY
    | typeof FEATURE_FLAG_AUTH_KEY
    | typeof FEATURE_FLAG_BLOCK_KEY
    | typeof FEATURE_FLAG_RENDER_KEY
    | typeof FEATURE_FLAG_HIDE_KEY,
  propertyKey?: string | symbol
) {
  const rule = getFeatureGateMetadata(target, key, propertyKey);
  return isFeatureRuleBlocked(rule, enabledFeatures as any);
}

export {
  FEATURE_FLAG_AUTH_KEY,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_HIDE_KEY,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_RENDER_KEY,
  FEATURE_FLAG_SERVICE_KEY,
};

export type { FeatureFlagClient };
