import { ErrorHandler, Inject, Injectable, Optional } from "@angular/core";
import { resolveSentryOptions, sanitizerOptionsOf } from "../options";
import { captureSentryException } from "../runtime";
import { sanitizeSentryAttributes } from "../sanitizer";
import type { SentrySanitizerOptions } from "../types";
import { resolveDecafSentryAngularOptions } from "./options";
import {
  getSentryAngularRuntime,
  runWithSentryAngularRuntime,
} from "./runtime";
import { DECAF_SENTRY_ANGULAR_CONFIG } from "./token";
import type {
  DecafSentryAngularOptions,
  SentryAngularRuntimeLike,
} from "./types";

/**
 * @description Captures an error through the resolved Angular Sentry runtime.
 * @summary When `runtime.captureException` is available, builds a sanitized
 * `{ level: "error" }` capture context via {@link sanitizeSentryAttributes} and
 * delegates to {@link captureSentryException}, which sanitizes the error with
 * {@link sanitizeSentryException} before Sentry egress. The raw error is never
 * forwarded; unsupported runtimes and any capture failure are swallowed so this
 * function never throws.
 * @param {SentryAngularRuntimeLike} runtime - Angular Sentry runtime to capture with.
 * @param {unknown} error - Uncaught or queued error value to sanitize and capture.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options used for last-mile egress redaction.
 * @returns {void}
 * @function captureWithRuntime
 */
function captureWithRuntime(
  runtime: SentryAngularRuntimeLike,
  error: unknown,
  sanitizer?: SentrySanitizerOptions
): void {
  try {
    if (typeof runtime.captureException === "function") {
      const context = sanitizeSentryAttributes({ level: "error" }, sanitizer);
      captureSentryException(runtime, error, context, sanitizer);
    }
  } catch {
    return;
  }
}

/**
 * @description Angular `ErrorHandler` that captures uncaught errors with Sentry.
 * @summary Resolves effective options, returns early when disabled, and
 * captures the error once on the explicit or resolved Angular Sentry runtime.
 * Errors and capture context are sanitized at Sentry egress through
 * {@link captureSentryException}/{@link sanitizeSentryException}; the raw
 * `Error` is never forwarded. When the runtime is not yet loaded the capture is
 * queued through {@link runWithSentryAngularRuntime}. All failures are swallowed
 * so Angular's error handling flow is never blocked.
 * @class DecafSentryErrorHandler
 * @extends ErrorHandler
 */
@Injectable({ providedIn: "root" })
export class DecafSentryErrorHandler extends ErrorHandler {
  protected readonly config?: DecafSentryAngularOptions;

  /**
   * @description Creates the Angular Sentry error handler.
   * @param {DecafSentryAngularOptions} [config] - Injected Angular Sentry options.
   */
  constructor(
    @Optional()
    @Inject(DECAF_SENTRY_ANGULAR_CONFIG)
    config?: DecafSentryAngularOptions
  ) {
    super();
    this.config = config;
  }

  /**
   * @description Captures an uncaught Angular error with Sentry.
   * @summary Returns immediately when disabled; otherwise resolves the
   * sanitizer options and captures the error with sanitized context and
   * sanitized exception egress through the explicit runtime, an already
   * available runtime, or queues the capture until the lazy runtime is ready.
   * The raw `Error` is never forwarded to Sentry. Never throws.
   * @param {unknown} error - The error reported by Angular.
   * @returns {void}
   */
  handleError(error: unknown): void {
    try {
      const options = resolveDecafSentryAngularOptions(this.config);
      if (options.enabled === false) return;
      const sanitizer = sanitizerOptionsOf(resolveSentryOptions(options));
      const explicit = options.runtime;
      const runtime = explicit ?? getSentryAngularRuntime();
      if (runtime) {
        captureWithRuntime(runtime, error, sanitizer);
        return;
      }
      runWithSentryAngularRuntime(
        (resolved) => captureWithRuntime(resolved, error, sanitizer),
        explicit
      );
    } catch {
      return;
    }
  }
}
