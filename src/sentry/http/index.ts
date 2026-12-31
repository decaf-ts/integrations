/**
 * @module integrations/sentry/http
 * @summary Optional Express-style middleware for Sentry request breadcrumbs/tags.
 * @description Exposes {@link sentryHttpMiddleware} (plus
 * `createSentryHttpMiddleware`, `sentryExpressMiddleware`,
 * `createSentryExpressMiddleware`, and the default export) as an optional
 * Express-compatible middleware without changing `for-http`. For each response
 * object it adds request tags/breadcrumbs once, then records the final status
 * on the `finish` event as tags/breadcrumb only. It never captures exceptions,
 * never copies raw headers/context/JWTs, and always calls `next()` even when
 * instrumentation throws.
 * @example
 * ```ts
 * import express from "express";
 * import { sentryHttpMiddleware } from "@decaf-ts/integrations/sentry/http";
 *
 * const app = express();
 * app.use(sentryHttpMiddleware()); // breadcrumbs/tags only; no capture
 * ```
 */
import { resolveSentryOptions, sanitizerOptionsOf } from "../options";
import {
  addSentryResponseStatus,
  buildSentryRequestAttributes,
  instrumentSentryRequest,
} from "../request";
import { runWithSentryRuntime } from "../runtime";
import type {
  DecafRequestContextLike,
  DecafRequestLike,
  DecafResponseLike,
  SentryHttpMiddlewareOptions,
} from "../types";

/** Tracks responses already instrumented so a reused response object is tagged once. */
const instrumentedResponses = new WeakSet<object>();

/**
 * @description Resolves the Decaf request context for the middleware.
 * @summary Uses `options.getContext(req, res)` first (swallowing errors), then
 * falls back to `req.decafContext`, `req.requestContext`, or `req.context`
 * when the value exposes `getOrUndefined` or `get`.
 * @param {DecafRequestLike} req - Request-like object.
 * @param {DecafResponseLike} res - Response-like object.
 * @param {SentryHttpMiddlewareOptions} options - Middleware options.
 * @returns {unknown} A context-like object or `undefined`.
 */
function contextOf(
  req: DecafRequestLike,
  res: DecafResponseLike,
  options: SentryHttpMiddlewareOptions
): unknown {
  if (typeof options.getContext === "function") {
    try {
      const context = options.getContext(req, res);
      if (context) return context;
    } catch {
      return undefined;
    }
  }
  const candidate = req as Record<string, unknown>;
  for (const key of ["decafContext", "requestContext", "context"]) {
    try {
      const value = candidate[key];
      if (
        value &&
        typeof value === "object" &&
        (typeof (value as { getOrUndefined?: unknown }).getOrUndefined ===
          "function" ||
          typeof (value as { get?: unknown }).get === "function")
      ) {
        return value;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * @description Creates an Express-style Sentry request-instrumentation middleware.
 * @summary On the first encounter of a response object (tracked by a
 * `WeakSet`) and when resolved `enabled !== false`, resolves the request
 * context, builds sanitized request attributes, and instruments the request
 * with tags and a breadcrumb. It then registers a one-shot `finish` listener
 * (falling back to `on`) that records `res.statusCode` as tags/breadcrumb.
 * Exceptions are never captured. Any internal error is swallowed, and `next()`
 * is always invoked in a `finally` block so the request pipeline continues.
 * @param {SentryHttpMiddlewareOptions} [options] - Middleware and Sentry options.
 * @returns {(req: DecafRequestLike, res: DecafResponseLike, next: () => void) => void}
 * Express-compatible middleware function.
 * @function sentryHttpMiddleware
 */
export function sentryHttpMiddleware(
  options?: SentryHttpMiddlewareOptions
): (req: DecafRequestLike, res: DecafResponseLike, next: () => void) => void {
  return function decafSentryHttpMiddleware(
    req: DecafRequestLike,
    res: DecafResponseLike,
    next: () => void
  ): void {
    try {
      const resolved = resolveSentryOptions(
        options
      ) as SentryHttpMiddlewareOptions;
      if (resolved.enabled !== false && res && typeof res === "object") {
        if (!instrumentedResponses.has(res)) {
          instrumentedResponses.add(res);
          const context = contextOf(req, res, {
            ...resolved,
            getContext: options?.getContext,
          }) as DecafRequestContextLike | undefined;
          const sanitizer = sanitizerOptionsOf(resolved);
          const attributes = buildSentryRequestAttributes(
            req,
            context,
            sanitizer
          );
          const instrumentationOptions = {
            ...resolved,
            setTags: options?.setTags ?? resolved.setTags,
            addBreadcrumb: options?.addBreadcrumb ?? resolved.addBreadcrumb,
          };
          runWithSentryRuntime(
            (runtime) =>
              instrumentSentryRequest(runtime, attributes, instrumentationOptions),
            resolved.runtime
          );
          const finish = () => {
            try {
              runWithSentryRuntime(
                (runtime) =>
                  addSentryResponseStatus(
                    runtime,
                    attributes,
                    res.statusCode,
                    instrumentationOptions
                  ),
                resolved.runtime
              );
            } catch {
              return;
            }
          };
          try {
            if (typeof res.once === "function") {
              res.once("finish", finish);
            } else if (typeof res.on === "function") {
              res.on("finish", finish);
            }
          } catch {
            return;
          }
        }
      }
    } catch {
      return;
    } finally {
      if (typeof next === "function") next();
    }
  };
}

/**
 * @description Creates a {@link sentryHttpMiddleware} instance.
 * @summary Convenience factory equivalent to `sentryHttpMiddleware(options)`.
 * @param {SentryHttpMiddlewareOptions} [options] - Middleware and Sentry options.
 * @returns {Function} Express-compatible middleware function.
 * @function createSentryHttpMiddleware
 */
export function createSentryHttpMiddleware(
  options?: SentryHttpMiddlewareOptions
): (req: DecafRequestLike, res: DecafResponseLike, next: () => void) => void {
  return sentryHttpMiddleware(options);
}

/** Express-flavored alias of {@link sentryHttpMiddleware}. */
export const sentryExpressMiddleware = sentryHttpMiddleware;
/** Express-flavored alias of {@link createSentryHttpMiddleware}. */
export const createSentryExpressMiddleware = createSentryHttpMiddleware;

/** Default export alias of {@link sentryHttpMiddleware}. */
export default sentryHttpMiddleware;
