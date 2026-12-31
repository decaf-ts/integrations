/**
 * @module integrations/sentry/angular
 * @summary Optional Angular entry point for the Sentry integration.
 * @description Exposes the Angular providers, module, error handler, navigation
 * instrumentation, route metadata resolution helpers, and lazy Angular Sentry
 * runtime shim. Importing this subpath installs the core Sentry Decoration
 * extensions and the idempotent Angular route-decorator extensions; it never
 * statically imports `@sentry/angular`, `@sentry/browser`, or
 * `@decaf-ts/for-angular`.
 */
export * from "./constants";
export * from "./types";
export * from "./options";
export * from "./token";
export * from "./runtime";
export * from "./trace";
export * from "./error-handler";
export * from "./instrumentation";
export * from "./providers";
export * from "./module";
export * from "./extensions";
export * from "./state";

import { installSentryExtensions } from "../index";
import { installSentryAngularExtensions } from "./extensions";

installSentryExtensions();
installSentryAngularExtensions();
