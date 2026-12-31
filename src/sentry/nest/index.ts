/**
 * @module integrations/sentry/nest
 * @summary Optional Nest/Decaf request-instrumentation seam for Sentry.
 * @description Provides the `DecafRequestHandler`-compatible
 * {@link SentryRequestInstrumentation} handler (and aliases) that adds only
 * Sentry breadcrumbs and `decaf.*` tags for incoming requests. It never
 * captures exceptions by default (server capture stays with
 * `DecafExceptionFilter`/the logger), never copies raw context, headers, tokens,
 * or JWTs, and requires no changes to `for-nest` or `for-http`. Install it
 * through the existing for-nest handler/interceptor seam.
 * @example
 * ```ts
 * import { SentryRequestInstrumentation } from "@decaf-ts/integrations/sentry/nest";
 *
 * const sentryRequests = new SentryRequestInstrumentation({
 *   setTags: true,
 *   addBreadcrumb: true,
 * });
 * // register through the for-nest DecafCoreModule handlers / interceptor seam
 * ```
 */
import { resolveSentryOptions, sanitizerOptionsOf } from "../options";
import {
  buildSentryRequestAttributes,
  instrumentSentryRequest,
} from "../request";
import { runWithSentryRuntime } from "../runtime";
import type { SentryRequestInstrumentationOptions } from "../types";

/**
 * @description Request handler that adds Sentry breadcrumbs/tags for a Decaf request.
 * @summary Implements the existing `DecafRequestHandler` shape
 * (`async handle(context, req, res?)`) without modifying `for-nest`. On each
 * request it builds sanitized request attributes from
 * {@link buildSentryRequestAttributes} (request method/path/operation/uuid plus
 * named auth/context keys only — never raw context, headers, or JWTs) and
 * forwards them through the Sentry runtime shim. It emits tags and a breadcrumb
 * only; it never captures exceptions by default. Disabled when
 * `enabled === false`, swallows all errors, and never blocks the request
 * pipeline.
 * @class SentryRequestInstrumentation
 * @example
 * ```ts
 * import { SentryRequestInstrumentation } from "@decaf-ts/integrations/sentry/nest";
 *
 * const handler = new SentryRequestInstrumentation({ breadcrumbs: true });
 * await handler.handle(decafContext, req);
 * ```
 */
export class SentryRequestInstrumentation {
  /** Per-instance instrumentation and Sentry options. */
  protected readonly options?: SentryRequestInstrumentationOptions;

  /**
   * @description Creates a Sentry request handler.
   * @param {SentryRequestInstrumentationOptions} [options] - Instrumentation options.
   */
  constructor(options?: SentryRequestInstrumentationOptions) {
    this.options = options;
  }

  /**
   * @description Instruments one request.
   * @summary No-op when resolved `enabled === false`. Resolves effective
   * options, builds sanitized attributes from the request and named context
   * keys, and publishes them to the Sentry runtime (tags/breadcrumb only; no
   * exception capture). All errors are swallowed so request handling continues.
   * @param {any} context - Decaf request context.
   * @param {any} req - Request object.
   * @param {any} [_res] - Optional response object (unused).
   * @returns {Promise<void>} Resolves after tagging/breadcrumb emission.
   */
  async handle(context: any, req: any, _res?: any): Promise<void> {
    const options = resolveSentryOptions(
      this.options
    ) as SentryRequestInstrumentationOptions;
    if (options.enabled === false) return;
    try {
      const sanitizer = sanitizerOptionsOf(options);
      const attributes = buildSentryRequestAttributes(req, context, sanitizer);
      runWithSentryRuntime(
        (runtime) =>
          instrumentSentryRequest(runtime, attributes, {
            ...options,
            setTags: this.options?.setTags ?? options.setTags,
            addBreadcrumb:
              this.options?.addBreadcrumb ?? options.addBreadcrumb,
          }),
        options.runtime
      );
    } catch {
      return;
    }
  }
}

/**
 * @description Creates a {@link SentryRequestInstrumentation} handler.
 * @param {SentryRequestInstrumentationOptions} [options] - Instrumentation options.
 * @returns {SentryRequestInstrumentation} A new handler instance.
 * @function createSentryRequestHandler
 */
export function createSentryRequestHandler(
  options?: SentryRequestInstrumentationOptions
): SentryRequestInstrumentation {
  return new SentryRequestInstrumentation(options);
}

/** Alias of {@link SentryRequestInstrumentation}. */
export { SentryRequestInstrumentation as SentryRequestHandler };
/** Alias of {@link SentryRequestInstrumentation} for Nest request handlers. */
export { SentryRequestInstrumentation as SentryNestRequestHandler };
