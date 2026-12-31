/**
 * @module integrations/feature-flags/extensions
 * @summary Decorator-extension registration that reconciles feature-flag targets.
 * @description Extends persistence, validation, injectable, HTTP, and UI
 * decorators so decorating a target with them also reconciles pending
 * `@featureFlag` metadata against the final decorated class/property shape.
 */
import { Decoration } from "@decaf-ts/decoration";
import { PersistenceKeys } from "@decaf-ts/core";
import { InjectablesKeys } from "@decaf-ts/injectable-decorators";
import { ValidationKeys } from "@decaf-ts/decorator-validation";
import { ServerKeys } from "@decaf-ts/for-http/server";
import { FEATURE_FLAG_UI_GUARD_KEY } from "./constants";
import { reconcileFeatureFlagTarget } from "./decorators";

function featureFlagDecoratorExtension() {
  return function applyFeatureFlagExtension(
    target: any,
    propertyKey?: any,
    descriptor?: any
  ) {
    reconcileFeatureFlagTarget(target, propertyKey, descriptor);
    return undefined;
  };
}

const VALIDATION_EXTENSION_KEYS = Object.values(ValidationKeys).filter(
  (key) => key !== ValidationKeys.REFLECT
);

const UI_DECORATOR_EXTENSION_KEYS = [
  "visibleIf",
  "hideOn",
  "hideFor",
  "showFor",
  "renderIf",
  "uielement",
  "uiprop",
  "uichild",
] as const;

/**
 * Decorator metadata keys whose application triggers feature-flag target
 * reconciliation, covering persistence, server route, injectable, validation,
 * and UI decorator keys.
 */
export const FEATURE_FLAG_EXTENSION_KEYS: readonly string[] = [
  PersistenceKeys.TABLE,
  PersistenceKeys.COLUMN,
  PersistenceKeys.QUERY,
  PersistenceKeys.AUTH,
  PersistenceKeys.DECAF_ROUTE,
  ServerKeys.ROUTE,
  InjectablesKeys.INJECTABLE,
  InjectablesKeys.INJECT,
  PersistenceKeys.SERVICE,
  ...VALIDATION_EXTENSION_KEYS,
  ...UI_DECORATOR_EXTENSION_KEYS,
  FEATURE_FLAG_UI_GUARD_KEY,
];

let featureFlagExtensionsRegistered = false;

/**
 * Registers the feature-flag decorator extension hooks once per process.
 * Repeated calls are idempotent; the module also invokes this at import time.
 */
export function registerFeatureFlagDecoratorExtensions(): void {
  if (featureFlagExtensionsRegistered) return;
  featureFlagExtensionsRegistered = true;
  for (const key of new Set(FEATURE_FLAG_EXTENSION_KEYS)) {
    Decoration.for(key)
      .extend({ decorator: featureFlagDecoratorExtension })
      .apply();
  }
}

registerFeatureFlagDecoratorExtensions();
