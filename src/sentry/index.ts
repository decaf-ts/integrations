/**
 * @module integrations/sentry
 * @summary Decaf logging and persistence telemetry bridge for Sentry.
 * @description Public entry point for `@decaf-ts/integrations/sentry`. Exposes
 * the record-aware {@link SentryTransport} and {@link SentryLogger}/
 * {@link SentryFactory}, the idempotent single-mode {@link installSentry}
 * installers, the A5.4 level/attribute mapper, the defense-in-depth sanitizer,
 * the lazy optional `@sentry/node` runtime shim, the optional
 * `@transactional` Decoration extension, and the optional persistence
 * observer. Importing this subpath auto-installs the transaction extension, but
 * never eagerly imports `@sentry/node` and never adds Sentry exports to the
 * package root barrel. The supported runtime is Node >=22.12 with
 * `@sentry/node ^11.30.0` installed as an optional peer and `Sentry.init`
 * owned by the application.
 * @example
 * ```ts
 * import { Logging } from "@decaf-ts/logging";
 * import { installSentry } from "@decaf-ts/integrations/sentry";
 *
 * installSentry({ mode: "factory" });
 * Logging.for("orders").error(new Error("boom"), { orderId: 42 });
 * ```
 */
export * from "./types";
export * from "./constants";
export * from "./options";
export * from "./runtime";
export * from "./sanitizer";
export * from "./mapper";
export * from "./transport";
export * from "./logger";
export * from "./install";
export * from "./transactional";
export * from "./observer";

import { installSentryExtensions } from "./transactional";

installSentryExtensions();
