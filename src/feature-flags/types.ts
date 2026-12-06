export type FeatureFlagMatchMode = "any" | "all";
export type FeatureFlagAccessSubjectType =
  | "user"
  | "account"
  | "namespace"
  | "model"
  | "route"
  | "ui";

export interface FeatureFlagRule {
  features: string[];
  match?: FeatureFlagMatchMode;
}

export interface FeatureFlagConfig {
  enabled?: boolean;
  description?: string;
  metadata?: Record<string, unknown>;
  scope?: string;
  targets?: string[];
  [key: string]: unknown;
}

export type FeatureFlagValue = boolean | FeatureFlagConfig;

export type FeatureFlagRegistry = Record<string, FeatureFlagValue>;

/**
 * UI gate mode for the target-aware `@featureFlag` decorator.
 *
 * The emitted gate `kind` is the UI effect selector. Contract 6.5 is
 * render-only: every feature-flag emitter (including `"hide"`, which is kept
 * only as a deprecated compatibility alias) produces a render gate (`"show"`)
 * that omits the target when the predicate is false. DOM-level hide gates are
 * owned by `ui-decorators` (`hideOn`/`hidden`/`hideFor`), not by feature flags.
 */
export type FeatureFlagUiMode =
  | boolean
  | "class"
  | "fields"
  | "both"
  | "render"
  | "hide"
  | "none";
/** Route gate mode for the target-aware `@featureFlag` decorator. */
export type FeatureFlagRouteMode =
  | boolean
  | "bootstrap"
  | "request"
  | "none";

export interface FeatureFlagOptions {
  match?: FeatureFlagMatchMode;
  defaultValue?: boolean;
  ui?: FeatureFlagUiMode;
  routes?: FeatureFlagRouteMode;
  routePhase?: "bootstrap" | "request";
  /** Alias for `routePhase` used by `featureRoute` overrides. */
  phase?: "bootstrap" | "request";
  service?: boolean;
  hideAs?: 403 | 404;
  operations?: string[];
  source?: "model" | "controller" | "method" | "repository";
}

export type FeatureFlagRuleOptions = FeatureFlagOptions;

export interface FeatureFlagEnvironmentShape {
  featureFlag?: FeatureFlagRegistry;
}

export interface FeatureFlagAccessSubject {
  subjectType: FeatureFlagAccessSubjectType;
  subjectKey: string;
}

export interface FeatureFlagAccessInput extends FeatureFlagAccessSubject {
  featureKey: string;
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface FeatureFlagAccessQuery extends FeatureFlagAccessSubject {
  featureKey?: string;
  featureKeys?: string[];
  enabled?: boolean;
}

export interface FeatureFlagReaderInput {
  source?: FeatureFlagEnvironmentShape | unknown;
  [key: string]: unknown;
}

export interface FeatureFlagReaderConfig {
  readerConfig?: FeatureFlagReaderInput;
}
