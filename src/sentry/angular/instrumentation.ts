import {
  DestroyRef,
  Inject,
  Injectable,
  OnDestroy,
  Optional,
} from "@angular/core";
import { EventType, NavigationEnd, Router } from "@angular/router";
import {
  SentryAngularNavigationBreadcrumbCategory,
  SentryAngularRouteContext,
  SentryAngularRouteTags,
} from "./constants";
import { resolveSentryOptions, sanitizerOptionsOf } from "../options";
import { sanitizeSentryString } from "../sanitizer";
import type { SentrySanitizerOptions } from "../types";
import { resolveDecafSentryAngularOptions } from "./options";
import { resolveNavigationRouteMetadata } from "./route-metadata";
import {
  getSentryAngularRuntime,
  runWithSentryAngularRuntime,
} from "./runtime";
import { DECAF_SENTRY_ANGULAR_CONFIG } from "./token";
import type {
  DecafSentryAngularOptions,
  SentryAngularRouteEnrichment,
  SentryAngularRuntimeLike,
} from "./types";

interface SubscriptionLike {
  unsubscribe(): void;
}

function deepestSnapshot(root: any): any {
  let current = root;
  while (current && current.firstChild) current = current.firstChild;
  return current;
}

function isNavigationEnd(event: any): boolean {
  return (
    event instanceof NavigationEnd ||
    (!!event && event.type === EventType.NavigationEnd)
  );
}

/**
 * @description Builds the combined, sanitized guard tag value.
 * @summary Merges `guardKeys` and `guardSlots` into a deduplicated
 * comma-separated string and passes it through
 * {@link sanitizeSentryString} with the optional sanitizer options. Returns
 * `undefined` when neither guard list has entries.
 * @param {SentryAngularRouteEnrichment} metadata - Resolved route enrichment metadata.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options for string egress redaction.
 * @returns {string | undefined} Sanitized guard value or `undefined`.
 * @function guardValue
 */
function guardValue(
  metadata: SentryAngularRouteEnrichment,
  sanitizer?: SentrySanitizerOptions
): string | undefined {
  const values = [
    ...(metadata.guardKeys ?? []),
    ...(metadata.guardSlots ?? []).map((slot) => `${slot}`),
  ];
  return values.length
    ? sanitizeSentryString([...new Set(values)].join(","), sanitizer)
    : undefined;
}

/**
 * @description Builds sanitized `decaf.route.*` tags from route metadata.
 * @summary Maps route name, path, model, operation, and combined guard values
 * to Sentry route tags, applying {@link sanitizeSentryString} with the optional
 * sanitizer options to every tag string (including the guard value via
 * {@link guardValue}) before returning the tag record.
 * @param {SentryAngularRouteEnrichment} metadata - Resolved route enrichment metadata.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options for string egress redaction.
 * @returns {Record<string, string>} Sanitized Sentry tag key/value pairs.
 * @function buildTags
 */
function buildTags(
  metadata: SentryAngularRouteEnrichment,
  sanitizer?: SentrySanitizerOptions
): Record<string, string> {
  const safe = (value: string) => sanitizeSentryString(value, sanitizer);
  const tags: Record<string, string> = {};
  if (metadata.routeName) {
    tags[SentryAngularRouteTags.name] = safe(metadata.routeName);
  }
  if (metadata.path !== undefined) {
    tags[SentryAngularRouteTags.path] = safe(metadata.path);
  }
  if (metadata.model) tags[SentryAngularRouteTags.model] = safe(metadata.model);
  if (metadata.operation) {
    tags[SentryAngularRouteTags.operation] = safe(metadata.operation);
  }
  const guard = guardValue(metadata, sanitizer);
  if (guard) tags[SentryAngularRouteTags.guard] = guard;
  return tags;
}

/**
 * @description Builds the sanitized `decaf.route` Sentry context payload.
 * @summary Maps route name, path, model, operation, guard keys, and guard slots
 * into the context record, applying {@link sanitizeSentryString} with the
 * optional sanitizer options to every string value and guard-list entry before
 * returning.
 * @param {SentryAngularRouteEnrichment} metadata - Resolved route enrichment metadata.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options for string egress redaction.
 * @returns {Record<string, unknown>} Sanitized route context fields.
 * @function buildContext
 */
function buildContext(
  metadata: SentryAngularRouteEnrichment,
  sanitizer?: SentrySanitizerOptions
): Record<string, unknown> {
  const safe = (value: string) => sanitizeSentryString(value, sanitizer);
  const context: Record<string, unknown> = {};
  if (metadata.routeName) context["routeName"] = safe(metadata.routeName);
  if (metadata.path !== undefined) context["path"] = safe(metadata.path);
  if (metadata.model) context["model"] = safe(metadata.model);
  if (metadata.operation) context["operation"] = safe(metadata.operation);
  if (metadata.guardKeys?.length) {
    context["guardKeys"] = metadata.guardKeys.map(safe);
  }
  if (metadata.guardSlots?.length) {
    context["guardSlots"] = metadata.guardSlots.map(safe);
  }
  return context;
}

/**
 * @description Applies sanitized route enrichment to a Sentry runtime.
 * @summary Builds sanitized tags via {@link buildTags} and context via
 * {@link buildContext} using the optional sanitizer options, then applies them
 * to the runtime (`setTags`/`setTag`, `setContext`) or current scope, copies
 * the sanitized tags onto the active span's attributes, and adds a navigation
 * breadcrumb whose message and data (`context` merged with `tags`) already pass
 * through {@link sanitizeSentryString}. Span and outer enrichment failures are
 * swallowed so instrumentation is best-effort and never throws.
 * @param {SentryAngularRuntimeLike} runtime - Angular Sentry runtime to enrich.
 * @param {SentryAngularRouteEnrichment} metadata - Resolved route enrichment metadata.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options for string egress redaction.
 * @returns {void}
 * @function applyEnrichment
 */
function applyEnrichment(
  runtime: SentryAngularRuntimeLike,
  metadata: SentryAngularRouteEnrichment,
  sanitizer?: SentrySanitizerOptions
): void {
  const tags = buildTags(metadata, sanitizer);
  const context = buildContext(metadata, sanitizer);
  try {
    const scope =
      typeof runtime.getCurrentScope === "function"
        ? runtime.getCurrentScope()
        : undefined;
    if (Object.keys(tags).length) {
      if (typeof runtime.setTags === "function") {
        runtime.setTags(tags);
      } else if (typeof runtime.setTag === "function") {
        for (const [key, value] of Object.entries(tags)) {
          runtime.setTag(key, value);
        }
      } else if (scope) {
        if (typeof scope.setTags === "function") scope.setTags(tags);
        else if (typeof scope.setTag === "function") {
          for (const [key, value] of Object.entries(tags)) {
            scope.setTag(key, value);
          }
        }
      }
    }
    if (Object.keys(context).length) {
      if (typeof runtime.setContext === "function") {
        runtime.setContext(SentryAngularRouteContext, context);
      } else if (scope && typeof scope.setContext === "function") {
        scope.setContext(SentryAngularRouteContext, context);
      }
    }
    try {
      const span =
        typeof runtime.getActiveSpan === "function"
          ? runtime.getActiveSpan()
          : undefined;
      if (span) {
        if (typeof span.setAttributes === "function") {
          span.setAttributes(tags);
        } else if (typeof span.setAttribute === "function") {
          for (const [key, value] of Object.entries(tags)) {
            span.setAttribute(key, value);
          }
        }
      }
    } catch {
      // enrichment is best-effort
    }
    const breadcrumb = {
      category: SentryAngularNavigationBreadcrumbCategory,
      level: "info",
      message: sanitizeSentryString(
        `decaf.route ${metadata.path ?? ""}`.trim(),
        sanitizer
      ),
      data: { ...context, ...tags },
    };
    if (typeof runtime.addBreadcrumb === "function") {
      runtime.addBreadcrumb(breadcrumb);
    } else if (scope && typeof scope.addBreadcrumb === "function") {
      scope.addBreadcrumb(breadcrumb);
    }
  } catch {
    return;
  }
}

/**
 * @description Subscribes to Angular router navigation and enriches Sentry.
 * @summary On each `NavigationEnd` it resolves route metadata and the Sentry
 * sanitizer options, then adds sanitized `decaf.route.*` tags, a `decaf.route`
 * context, active-span attributes, and a `navigation` breadcrumb through the
 * Sentry runtime; strings pass through {@link sanitizeSentryString} before
 * egress. All enrichment is best-effort and swallows errors. `start` is
 * idempotent, `stop` unsubscribes, and `DestroyRef`/`ngOnDestroy` teardown stops
 * the subscription.
 * @class SentryNavigationInstrumentation
 * @example
 * ```ts
 * import { SentryNavigationInstrumentation } from "@decaf-ts/integrations/sentry/angular";
 *
 * const instrumentation = inject(SentryNavigationInstrumentation);
 * instrumentation.start();
 * ```
 */
@Injectable({ providedIn: "root" })
export class SentryNavigationInstrumentation implements OnDestroy {
  protected readonly router?: Router;
  protected readonly config?: DecafSentryAngularOptions;
  protected readonly destroyRef?: DestroyRef;
  protected subscription: SubscriptionLike | undefined;
  protected started = false;
  protected destroyed = false;

  /**
   * @description Creates the navigation instrumentation service.
   * @param {Router} [router] - Optional Angular router whose events are observed.
   * @param {DecafSentryAngularOptions} [config] - Injected Angular Sentry options.
   * @param {DestroyRef} [destroyRef] - Optional destroy hook used to stop on teardown.
   */
  constructor(
    @Optional() @Inject(Router) router?: Router,
    @Optional()
    @Inject(DECAF_SENTRY_ANGULAR_CONFIG)
    config?: DecafSentryAngularOptions,
    @Optional() @Inject(DestroyRef) destroyRef?: DestroyRef
  ) {
    this.router = router;
    this.config = config;
    this.destroyRef = destroyRef;
    if (this.destroyRef) {
      this.destroyRef.onDestroy(() => this.destroy());
    }
  }

  /** @description Whether the router event subscription is currently active. */
  get isStarted(): boolean {
    return this.started;
  }

  /**
   * @description Starts listening to Angular router navigation events.
   * @summary Returns `false` when already started/destroyed, disabled, or no
   * router event stream is available; otherwise subscribes once and returns
   * `true`. Subscription failures are swallowed and leave the service stopped.
   * @returns {boolean} `true` when the subscription was established.
   */
  start(): boolean {
    if (this.started || this.destroyed) return false;
    const options = resolveDecafSentryAngularOptions(this.config);
    if (options.enabled === false) return false;
    const events = this.router?.events;
    if (!events || typeof events.subscribe !== "function") return false;
    this.started = true;
    try {
      this.subscription = events.subscribe((event: any) => {
        if (!isNavigationEnd(event)) return;
        this.enrich(event);
      });
    } catch {
      this.started = false;
      this.subscription = undefined;
      return false;
    }
    return true;
  }

  /**
   * @description Enriches Sentry with sanitized metadata for a navigation event.
   * @summary Resolves effective options and returns when disabled, resolves the
   * sanitizer options from {@link resolveSentryOptions}, resolves route metadata
   * from the deepest router snapshot with those sanitizer options (returning
   * early for missing or opted-out metadata), and applies sanitized enrichment
   * via {@link applyEnrichment} on the explicit or available runtime, queueing
   * through {@link runWithSentryAngularRuntime} when lazy loading is needed.
   * Failures are swallowed so enrichment never interferes with navigation.
   * @param {any} event - Angular router navigation event.
   * @returns {void}
   * @function enrich
   */
  protected enrich(event: any): void {
    try {
      const options = resolveDecafSentryAngularOptions(this.config);
      if (options.enabled === false) return;
      const sanitizer = sanitizerOptionsOf(resolveSentryOptions(options));
      const snapshot = deepestSnapshot(
        this.router?.routerState?.snapshot?.root
      );
      const metadata = resolveNavigationRouteMetadata(
        snapshot,
        snapshot?.routeConfig,
        event?.urlAfterRedirects ?? event?.url,
        sanitizer
      );
      if (!metadata || metadata.optOut) return;
      const explicit = options.runtime;
      const runtime = explicit ?? getSentryAngularRuntime();
      if (runtime) {
        applyEnrichment(runtime, metadata, sanitizer);
        return;
      }
      runWithSentryAngularRuntime(
        (resolved) => applyEnrichment(resolved, metadata, sanitizer),
        explicit
      );
    } catch {
      return;
    }
  }

  /**
   * @description Stops the router subscription.
   * @summary Unsubscription errors are swallowed; the service can be started
   * again while it has not been destroyed.
   * @returns {void}
   */
  stop(): void {
    try {
      this.subscription?.unsubscribe();
    } catch {
      // ignore cleanup errors
    }
    this.subscription = undefined;
    this.started = false;
  }

  /**
   * @description Permanently stops the service and prevents restart.
   * @returns {void}
   */
  destroy(): void {
    this.destroyed = true;
    this.stop();
  }

  /**
   * @description Angular destroy hook; delegates to {@link destroy}.
   * @returns {void}
   */
  ngOnDestroy(): void {
    this.destroy();
  }
}
