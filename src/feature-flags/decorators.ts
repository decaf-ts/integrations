/**
 * @module integrations/feature-flags/decorators
 * @summary Target-aware feature-flag decorators and legacy metadata helpers.
 * @description Applies feature rules to models, services, routes, repositories,
 * and UI properties, reconciling route gates and UI visibility gates against
 * the decorated target's final metadata shape.
 */
import {
  Metadata,
  metadata,
  methodMetadata,
  propMetadata,
} from "@decaf-ts/decoration";
import { PersistenceKeys } from "@decaf-ts/core";
import {
  getInjectKey,
  Injectables,
  InjectablesKeys,
} from "@decaf-ts/injectable-decorators";
import { BlockOperationIf } from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import {
  appendRouteGate,
  applyRouteGateExtension,
  ROUTE_GATE,
  ROUTE_GATE_MEMBERS,
  ServerKeys,
  type RouteGateMetadata,
  type RouteGatePhase,
  type RouteGateSource,
} from "@decaf-ts/for-http/server";
import {
  FEATURE_FLAG_APPLICATIONS_KEY,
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

type FeatureFlagArtifactTag =
  | "service-rule"
  | "model-rule"
  | "block-rule"
  | "class-ui-gate"
  | "member-ui-gate"
  | "block-operations"
  | "route-gate:model"
  | "route-gate:controller"
  | "route-gate:method"
  | "route-gate:repository";

interface FeatureFlagApplicationRecord {
  rule: FeatureFlagRule;
  options: FeatureFlagOptions;
  tags: FeatureFlagArtifactTag[];
  hasDescriptor: boolean;
}

interface FeatureFlagApplicationStore {
  class: FeatureFlagApplicationRecord[];
  members: Record<string, FeatureFlagApplicationRecord[]>;
}

interface DesiredFeatureFlagArtifacts {
  serviceRule: boolean;
  modelRule: boolean;
  blockRule: boolean;
  classUi: boolean;
  memberUi: boolean;
  blockOperations: boolean;
  routeGate: {
    gate: RouteGateMetadata;
    tag: FeatureFlagArtifactTag;
  } | null;
}

const ROUTE_GATE_TAG_PREFIX = "route-gate:";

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

/** Context passed to UI visibility-gate predicates at render time. */
export type FeatureFlagUiContext = {
  /** Decorated class, model, or component instance being rendered. */
  target?: object;
  /** Property or field name the gate applies to. */
  property?: string;
  /** Operation being performed, when relevant. */
  operation?: string;
  /** Namespaces active in the UI context. */
  namespaces?: ReadonlySet<string>;
  /** Global props available to the UI context. */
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

function hasInjectableMetadata(ctor: any): boolean {
  if (typeof ctor !== "function") return false;
  return !!Reflect.getMetadata(
    getInjectKey(InjectablesKeys.INJECTABLE),
    ctor
  );
}

function isServiceCtor(ctor: any): boolean {
  if (typeof ctor !== "function") return false;
  const canonical = Metadata.constr(ctor) || ctor;
  const services = (
    Injectables as unknown as {
      services?: () => Record<string, unknown>;
    }
  ).services?.();
  if (
    services &&
    (Object.values(services).includes(ctor) ||
      Object.values(services).includes(canonical))
  ) {
    return true;
  }
  if (isModelCtor(ctor) || isModelCtor(canonical)) return false;
  return hasInjectableMetadata(ctor) || hasInjectableMetadata(canonical);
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
    !!Metadata.get(owner, Metadata.key(PersistenceKeys.DECAF_ROUTE, key)) ||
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

function routesEnabled(options: FeatureFlagOptions): boolean {
  return options.routes !== "none" && options.routes !== false;
}

function routeGateTag(source: RouteGateSource): FeatureFlagArtifactTag {
  return `route-gate:${source}` as FeatureFlagArtifactTag;
}

function isRouteGateTag(tag: FeatureFlagArtifactTag): boolean {
  return tag.startsWith(ROUTE_GATE_TAG_PREFIX);
}

function cloneApplicationRecord(record: any): FeatureFlagApplicationRecord {
  const rule = record?.rule ?? { features: [], match: "any" };
  return {
    rule: {
      features: Array.isArray(rule.features) ? [...rule.features] : [],
      match: rule.match ?? "any",
    },
    options: { ...(record?.options ?? {}) },
    tags: Array.isArray(record?.tags)
      ? [...record.tags].filter(
          (tag): tag is FeatureFlagArtifactTag => typeof tag === "string"
        )
      : [],
    hasDescriptor: !!record?.hasDescriptor,
  };
}

function readApplicationStore(owner: any): FeatureFlagApplicationStore {
  const raw = Metadata.get(owner, FEATURE_FLAG_APPLICATIONS_KEY) as any;
  const store: FeatureFlagApplicationStore = { class: [], members: {} };
  if (Array.isArray(raw?.class)) {
    store.class = raw.class.map(cloneApplicationRecord);
  }
  if (raw?.members && typeof raw.members === "object") {
    for (const [prop, value] of Object.entries(raw.members)) {
      if (Array.isArray(value)) {
        store.members[prop] = value.map(cloneApplicationRecord);
      }
    }
  }
  return store;
}

function writeApplicationStore(
  owner: any,
  store: FeatureFlagApplicationStore
): void {
  Metadata.set(owner, FEATURE_FLAG_APPLICATIONS_KEY, store);
}

function recordFeatureFlagApplication(
  target: any,
  propertyKey: string | symbol | undefined,
  descriptor: PropertyDescriptor | undefined,
  rule: FeatureFlagRule,
  options: FeatureFlagOptions
): void {
  const owner = uiOwner(target);
  const store = readApplicationStore(owner);
  const record: FeatureFlagApplicationRecord = {
    rule: { features: [...rule.features], match: rule.match },
    options: { ...options },
    tags: [],
    hasDescriptor:
      typeof propertyKey !== "undefined" ? !!descriptor : false,
  };
  if (typeof propertyKey === "undefined") {
    store.class = [...store.class, record];
  } else {
    const key = propertyKey.toString();
    store.members[key] = [...(store.members[key] ?? []), record];
  }
  writeApplicationStore(owner, store);
}

function featureRouteGateKey(propertyKey?: string | symbol): string {
  return typeof propertyKey === "undefined"
    ? Metadata.key(ROUTE_GATE)
    : Metadata.key(ROUTE_GATE_MEMBERS, propertyKey.toString());
}

function readFeatureRouteGates(
  owner: any,
  propertyKey?: string | symbol
): RouteGateMetadata[] {
  const raw = Metadata.get(
    owner,
    featureRouteGateKey(propertyKey)
  ) as RouteGateMetadata[] | undefined;
  if (!Array.isArray(raw)) return [];
  return raw.map((gate) => ({
    ...gate,
    keys: [...gate.keys],
    ...(gate.operations ? { operations: [...gate.operations] } : {}),
  }));
}

function writeFeatureRouteGates(
  owner: any,
  propertyKey: string | symbol | undefined,
  gates: RouteGateMetadata[]
): void {
  Metadata.set(
    owner,
    featureRouteGateKey(propertyKey),
    gates.length ? gates : undefined
  );
}

function routeGateSignature(gate: RouteGateMetadata): string {
  return `${gate.phase}:${gate.match}:${gate.keys
    .slice()
    .sort()
    .join(",")}:${(gate.operations ?? []).slice().sort().join(",")}`;
}

function buildFeatureRouteGate(
  rule: FeatureFlagRule,
  options: FeatureFlagRuleOptions,
  source: RouteGateSource
): RouteGateMetadata {
  return {
    keys: rule.features,
    match: rule.match ?? "any",
    phase: routePhaseFor(options, "request"),
    hideAs: options.hideAs ?? 404,
    source,
    ...(options.operations ? { operations: options.operations } : {}),
  };
}

function applyFeatureRouteGateArtifact(
  owner: any,
  propertyKey: string | symbol | undefined,
  record: FeatureFlagApplicationRecord,
  desired: { gate: RouteGateMetadata; tag: FeatureFlagArtifactTag } | null
): void {
  const tagIndex = record.tags.findIndex(isRouteGateTag);
  const previousTag = tagIndex >= 0 ? record.tags[tagIndex] : undefined;
  const signature = routeGateSignature(
    buildFeatureRouteGate(record.rule, record.options, "model")
  );
  const gates = readFeatureRouteGates(owner, propertyKey);
  if (!desired) {
    if (previousTag) {
      const previousSource = previousTag.slice(ROUTE_GATE_TAG_PREFIX.length);
      const index = gates.findIndex(
        (gate) =>
          routeGateSignature(gate) === signature &&
          gate.source === previousSource
      );
      if (index >= 0) {
        gates.splice(index, 1);
        writeFeatureRouteGates(owner, propertyKey, gates);
      }
      record.tags.splice(tagIndex, 1);
    }
    return;
  }
  if (previousTag) {
    const previousSource = previousTag.slice(ROUTE_GATE_TAG_PREFIX.length);
    if (previousSource === desired.gate.source) {
      if (!gates.some((gate) => routeGateSignature(gate) === signature)) {
        gates.push(desired.gate);
        writeFeatureRouteGates(owner, propertyKey, gates);
      }
      return;
    }
    let index = gates.findIndex(
      (gate) =>
        routeGateSignature(gate) === signature &&
        gate.source === previousSource
    );
    if (index < 0) {
      index = gates.findIndex((gate) => routeGateSignature(gate) === signature);
    }
    if (index >= 0) {
      gates[index] = desired.gate;
    } else {
      gates.push(desired.gate);
    }
    writeFeatureRouteGates(owner, propertyKey, gates);
    record.tags[tagIndex] = desired.tag;
    return;
  }
  if (!gates.some((gate) => routeGateSignature(gate) === signature)) {
    gates.push(desired.gate);
    writeFeatureRouteGates(owner, propertyKey, gates);
  }
  record.tags.push(desired.tag);
}

function removeUiGateById(
  owner: any,
  propertyKey: string | symbol | undefined,
  id: string
): void {
  const key = uiGateKey(propertyKey);
  const existing =
    (Metadata.get(owner, key) as UIVisibilityGate[] | undefined) ?? [];
  const filtered = existing.filter((gate) => gate.id !== id);
  if (filtered.length !== existing.length) {
    Metadata.set(owner, key, filtered.length ? filtered : undefined);
  }
}

function desiredFeatureFlagArtifacts(
  owner: any,
  propertyKey: string | symbol | undefined,
  record: FeatureFlagApplicationRecord,
  isMember: boolean,
  hasDescriptor: boolean
): DesiredFeatureFlagArtifacts {
  const { rule, options } = record;
  const empty: DesiredFeatureFlagArtifacts = {
    serviceRule: false,
    modelRule: false,
    blockRule: false,
    classUi: false,
    memberUi: false,
    blockOperations: false,
    routeGate: null,
  };
  if (isMember) {
    if (typeof propertyKey === "undefined" || !hasDescriptor) {
      return { ...empty, memberUi: true };
    }
    const ownerHasRoute = hasRouteMetadata(owner, propertyKey);
    if (routesEnabled(options) && (ownerHasRoute || !isModelCtor(owner))) {
      const source: RouteGateSource = ownerHasRoute
        ? "repository"
        : "method";
      return {
        ...empty,
        routeGate: {
          gate: buildFeatureRouteGate(rule, options, source),
          tag: routeGateTag(source),
        },
      };
    }
    return { ...empty, memberUi: true };
  }
  const service = isServiceCtor(owner);
  const model = !service && isModelCtor(owner);
  const serviceRule = options.service !== false;
  if (service) {
    return { ...empty, serviceRule, modelRule: true };
  }
  if (model) {
    const uiMode = options.ui ?? "class";
    const classUi = uiMode !== "none" && uiMode !== false;
    if (options.routes === "request") {
      return {
        ...empty,
        serviceRule,
        modelRule: true,
        blockRule: true,
        classUi,
        routeGate: {
          gate: buildFeatureRouteGate(rule, options, "model"),
          tag: routeGateTag("model"),
        },
      };
    }
    return {
      ...empty,
      serviceRule,
      modelRule: true,
      blockRule: true,
      classUi,
      blockOperations: routesEnabled(options),
    };
  }
  if (!routesEnabled(options)) {
    return { ...empty, serviceRule };
  }
  return {
    ...empty,
    serviceRule,
    routeGate: {
      gate: buildFeatureRouteGate(rule, options, "controller"),
      tag: routeGateTag("controller"),
    },
  };
}

function reconcileRecordSet(
  owner: any,
  propertyKey: string | symbol | undefined,
  hasDescriptor: boolean,
  records: FeatureFlagApplicationRecord[]
): void {
  if (!records.length) return;
  const isMember = typeof propertyKey !== "undefined";
  const desired = records.map((record) =>
    desiredFeatureFlagArtifacts(
      owner,
      propertyKey,
      record,
      isMember,
      hasDescriptor
    )
  );
  const previousMemberUiIds = new Set<string>();
  const previousClassUiIds = new Set<string>();
  records.forEach((record) => {
    const kind = uiGateKind(record.options);
    const id = uiGateId(record.rule, kind);
    if (record.tags.includes("member-ui-gate")) previousMemberUiIds.add(id);
    if (record.tags.includes("class-ui-gate")) previousClassUiIds.add(id);
  });
  const desiredMemberUiIds = new Set<string>();
  const desiredClassUiIds = new Set<string>();
  records.forEach((record, index) => {
    const d = desired[index];
    const rule = record.rule;
    const options = record.options;
    const kind = uiGateKind(options);
    if (isMember) {
      applyFeatureRouteGateArtifact(owner, propertyKey, record, d.routeGate);
      if (d.memberUi) {
        desiredMemberUiIds.add(uiGateId(rule, kind));
        if (!record.tags.includes("member-ui-gate")) {
          addUiGate(owner, rule, options, kind, propertyKey);
          record.tags.push("member-ui-gate");
        }
      } else {
        const tagIndex = record.tags.indexOf("member-ui-gate");
        if (tagIndex >= 0) record.tags.splice(tagIndex, 1);
      }
      return;
    }
    if (d.serviceRule && !record.tags.includes("service-rule")) {
      appendRuleMetadata(owner, FEATURE_FLAG_SERVICE_KEY, rule);
      record.tags.push("service-rule");
    }
    if (d.modelRule && !record.tags.includes("model-rule")) {
      appendRuleMetadata(owner, FEATURE_FLAG_MODEL_KEY, rule);
      record.tags.push("model-rule");
    }
    if (d.blockRule && !record.tags.includes("block-rule")) {
      appendRuleMetadata(owner, FEATURE_FLAG_BLOCK_KEY, rule);
      record.tags.push("block-rule");
    }
    if (d.classUi) {
      desiredClassUiIds.add(uiGateId(rule, kind));
      if (!record.tags.includes("class-ui-gate")) {
        addUiGate(owner, rule, options, kind);
        record.tags.push("class-ui-gate");
      }
    } else {
      const tagIndex = record.tags.indexOf("class-ui-gate");
      if (tagIndex >= 0) record.tags.splice(tagIndex, 1);
    }
    if (d.blockOperations && !record.tags.includes("block-operations")) {
      applyBlockGate(owner, rule, options);
      record.tags.push("block-operations");
    }
    applyFeatureRouteGateArtifact(owner, propertyKey, record, d.routeGate);
  });
  previousMemberUiIds.forEach((id) => {
    if (!desiredMemberUiIds.has(id)) {
      removeUiGateById(owner, propertyKey, id);
    }
  });
  previousClassUiIds.forEach((id) => {
    if (!desiredClassUiIds.has(id)) {
      removeUiGateById(owner, undefined, id);
    }
  });
}

/**
 * Reconciles the feature-flag artifacts (service/model/block rules, UI gates,
 * and route gates) of a decorated target against all rules recorded for it.
 * Registered as an extension hook for supporting decorators.
 *
 * @param target - Class or prototype being decorated.
 * @param propertyKey - Member key when decorating a property or method.
 * @param descriptor - Property descriptor for method decorators.
 */
export function reconcileFeatureFlagTarget(
  target: any,
  propertyKey?: string | symbol,
  descriptor?: PropertyDescriptor
): void {
  const owner = uiOwner(target);
  const store = readApplicationStore(owner);
  const hasRecords =
    store.class.length > 0 ||
    Object.values(store.members).some((records) => records.length > 0);
  if (!hasRecords) return;
  if (typeof propertyKey === "undefined") {
    reconcileRecordSet(owner, undefined, false, store.class);
    for (const [prop, records] of Object.entries(store.members)) {
      if (!records.length) continue;
      const hasDescriptor = records.some((record) => record.hasDescriptor);
      reconcileRecordSet(owner, prop, hasDescriptor, records);
      if (hasDescriptor) {
        records.forEach((record) => {
          record.hasDescriptor = true;
        });
      }
    }
  } else {
    const key = propertyKey.toString();
    const records = store.members[key] ?? [];
    if (!records.length) return;
    const hasDescriptor =
      !!descriptor || records.some((record) => record.hasDescriptor);
    reconcileRecordSet(owner, propertyKey, hasDescriptor, records);
  }
  writeApplicationStore(owner, store);
}

/**
 * Target-aware feature-flag decorator for classes, properties, and methods.
 * Accepts feature keys plus an optional options object (for example
 * `@featureFlag({ match: "all", ui: "render", routes: "request" }, "key")`),
 * records service/model/route/UI gates appropriate to the decorated target,
 * and registers the evaluated keys with the runtime.
 *
 * @param args - Feature keys and/or a leading {@link FeatureFlagOptions} object.
 * @returns A decorator applicable to classes, properties, and methods.
 */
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
    recordFeatureFlagApplication(
      target,
      propertyKey,
      descriptor,
      rule,
      options
    );
    reconcileFeatureFlagTarget(target, propertyKey, descriptor);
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

/**
 * Route-gate override decorator that attaches a feature-flag route gate to a
 * controller, method, or repository target. Accepts feature keys and/or a
 * leading {@link FeatureFlagOptions} object; the gate source is inferred from
 * the target and existing route metadata.
 *
 * @param args - Feature keys and/or a leading {@link FeatureFlagOptions} object.
 * @returns A decorator applicable to classes and methods.
 */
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

/**
 * Gates service boot with a feature rule by storing service-flag metadata.
 *
 * @param features - Feature keys that must be enabled for the service to boot.
 * @returns A decorator applicable to classes, properties, and methods.
 */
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

/**
 * Adds a render-only UI visibility gate that omits the target when the feature
 * rule is not satisfied. Also records legacy render metadata and route-gate
 * extensions.
 *
 * @param features - Feature keys that must be enabled to render the target.
 * @returns A decorator applicable to classes, properties, and methods.
 */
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

/**
 * Deprecated compatibility alias for render-remove behavior.
 *
 * @deprecated Emits the same render gate (`"show"`) as {@link featureRender};
 * use `@featureRender` or `@featureFlag({ ui: "render" })` instead.
 * @param features - Feature keys that must be enabled to render the target.
 * @returns A decorator applicable to classes, properties, and methods.
 */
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

/**
 * @deprecated Legacy feature-flag rule/intent alias only. It records the
 * deprecated `FEATURE_FLAG_AUTH_KEY` metadata, registers rule keys, and invokes
 * the route-gate extension hook; it is not an auth mechanism and is not a
 * feature+auth or feature+namespace combiner (it adds no route enforcement).
 * Use `@featureFlag` for flag evaluation and `@auth`/`@uiguard` for auth;
 * decorations stack independently in either order. Apps wanting
 * auth-context-driven flags supply the OpenFeature `EvaluationContext` and may
 * compose `AuthGateProvider`/`AccessGateProvider`/`AccountGateProvider`
 * themselves.
 */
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
    // Deprecated compatibility marker only: keep the legacy metadata write and
    // route-gate extension hook unchanged; never add auth/namespace enforcement.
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

/**
 * Reads a legacy feature-flag rule stored under one of the feature metadata
 * keys for a target (and optional member).
 *
 * @param target - Class or prototype to read metadata from.
 * @param key - Metadata key to read.
 * @param propertyKey - Member key for property/method metadata.
 * @returns The stored rule, or `undefined` when none exists.
 */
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

/**
 * Evaluates whether a target's legacy feature rule is satisfied by an
 * enabled-feature map.
 *
 * @param target - Class or prototype to inspect.
 * @param enabledFeatures - Map of enabled feature keys/values.
 * @param key - Metadata key holding the rule.
 * @param propertyKey - Member key for property/method metadata.
 * @returns `true` when the rule is absent or satisfied.
 */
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

/**
 * Evaluates whether a target's legacy feature rule is blocked by an
 * enabled-feature map.
 *
 * @param target - Class or prototype to inspect.
 * @param enabledFeatures - Map of enabled feature keys/values.
 * @param key - Metadata key holding the rule.
 * @param propertyKey - Member key for property/method metadata.
 * @returns `true` when the rule is blocked by the current feature state.
 */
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
