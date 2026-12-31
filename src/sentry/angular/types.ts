import type { SentryOptions, SentryRuntimeLike } from "../types";

/**
 * @description Structural subset of the Angular Sentry runtime used by the shim.
 * @summary Extends the core runtime shape with the Angular-specific
 * `TraceService`/`traceService` hooks plus optional Angular init,
 * browser-tracing integration, and error-handler factories. Every member is
 * optional so partial mocks and namespace shapes work.
 * @interface SentryAngularRuntimeLike
 */
export interface SentryAngularRuntimeLike extends SentryRuntimeLike {
  /** @description Constructor for the Angular Sentry `TraceService`, when exposed. */
  TraceService?: new (...args: any[]) => unknown;
  /** @description Existing trace-service instance, used to detect an active Angular Sentry trace. */
  traceService?: unknown;
  /** @description Optional Sentry initialization function exposed by the Angular runtime. */
  init?: (...args: any[]) => unknown;
  /** @description Optional factory for the browser tracing integration. */
  browserTracingIntegration?: (...args: any[]) => unknown;
  /** @description Optional factory returning an error handler callback. */
  createErrorHandler?: (...args: any[]) => (error: unknown) => void;
  [key: string]: unknown;
}

/**
 * @description Options for the Angular Sentry bridge.
 * @summary Extends the core Sentry options with an optional explicit
 * `runtime` (typically supplied by tests or an application-owned instance).
 * @interface DecafSentryAngularOptions
 */
export interface DecafSentryAngularOptions extends SentryOptions {
  /** @description Explicit Angular Sentry runtime overriding the lazy shim. */
  runtime?: SentryAngularRuntimeLike;
}

/**
 * @description Route metadata used to enrich Sentry tags, context, and spans.
 * @summary Produced by the route-metadata resolver for `NavigationEnd` events;
 * all fields are optional, and `optOut: true` tells callers to skip
 * enrichment for the matched route.
 * @interface SentryAngularRouteEnrichment
 */
export interface SentryAngularRouteEnrichment {
  /** @description Route table name declared by `@uiroutes`. */
  routeName?: string;
  /** @description Matched route path. */
  path?: string;
  /** @description Model name associated with the route field. */
  model?: string;
  /** @description Operation name associated with the route field. */
  operation?: string;
  /** @description Guard configuration keys declared by `@uiguard`. */
  guardKeys?: string[];
  /** @description Guard slots declared by the slot decorators. */
  guardSlots?: string[];
  /** @description When `true`, the route opted out of Sentry enrichment. */
  optOut?: boolean;
}
