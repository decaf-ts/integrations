import { UIKeys } from "@decaf-ts/ui-decorators";

/**
 * @description Stable identifier for the Angular Sentry bridge.
 * @summary Used in diagnostics and install metadata to identify the
 * `@decaf-ts/integrations/sentry/angular` integration.
 * @constant {string}
 */
export const DecafSentryAngularIntegrationId = "decaf-sentry-angular";
/**
 * @description Name of the Angular DI token carrying `DecafSentryAngularOptions`.
 * @summary Kept as a string constant so the token name stays stable across
 * builds for diagnostics and tests.
 * @constant {string}
 */
export const DecafSentryAngularConfigTokenName = "DECAF_SENTRY_ANGULAR_CONFIG";

/**
 * @description Metadata namespace used for Sentry route enrichment.
 * @summary Passed to `Metadata.key` alongside the UI reflect key so Sentry
 * route metadata never collides with user route metadata.
 * @constant {string}
 */
export const SentryAngularNamespace = "sentry";
/**
 * @description Reflect metadata key shared with `@decaf-ts/ui-decorators`.
 * @summary Aliases `UIKeys.REFLECT` so route decorator metadata written by the
 * Angular UI layer can be read by the Sentry extensions.
 * @constant {string}
 */
export const SentryAngularReflect = UIKeys.REFLECT;

/**
 * @description Decoration keys for Angular route declarations.
 * @summary Maps the supported route decorators (`uiroutes`, `uipage`,
 * `uiguard`) to their Decoration registry keys.
 * @constant {object}
 */
export const SentryAngularRouteKeys = {
  ROUTES: "uiroutes",
  PAGE: "uipage",
  GUARD: "uiguard",
} as const;

/**
 * @description Decoration keys for Angular route guard slot declarations.
 * @summary Maps guard slot names (`canActivate`, `canActivateChild`,
 * `canMatch`, `canDeactivate`) to their Decoration keys.
 * @constant {object}
 */
export const SentryAngularSlotKeys = {
  canActivate: "uicanactivate",
  canActivateChild: "uicanactivatechild",
  canMatch: "uicanmatch",
  canDeactivate: "uicandeactivate",
} as const;

/**
 * @description Sentry tag names emitted for enriched routes.
 * @summary Maps route attribute names (`name`, `path`, `model`,
 * `operation`, `guard`) to their `decaf.route.*` Sentry tag keys.
 * @constant {object}
 */
export const SentryAngularRouteTags = {
  name: "decaf.route.name",
  path: "decaf.route.path",
  model: "decaf.route.model",
  operation: "decaf.route.operation",
  guard: "decaf.route.guard",
} as const;

/**
 * @description Sentry context key holding enriched route metadata.
 * @summary Route details are written under this context key on the active
 * Sentry scope and span.
 * @constant {string}
 */
export const SentryAngularRouteContext = "decaf.route";
/**
 * @description Sentry breadcrumb category for Angular navigation events.
 * @summary Used for the navigation breadcrumb emitted after route enrichment.
 * @constant {string}
 */
export const SentryAngularNavigationBreadcrumbCategory = "navigation";

/**
 * @description Module specifiers for the optional Angular Sentry peers.
 * @summary Dynamically imported with `webpackIgnore` by the lazy Angular
 * runtime shim (`@sentry/angular`, `@sentry/browser`).
 * @constant {object}
 */
export const SentryAngularSpecifiers = {
  angular: "@sentry/angular",
  browser: "@sentry/browser",
} as const;
