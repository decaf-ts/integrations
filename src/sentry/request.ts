import { SentryAttributes } from "./constants";
import { extractNamedContextAttributes } from "./context";
import { sanitizeSentryString } from "./sanitizer";
import type {
  DecafRequestContextLike,
  DecafRequestLike,
  SentryRequestInstrumentationOptions,
  SentryRuntimeLike,
  SentrySanitizerOptions,
} from "./types";
import { addSentryBreadcrumb, setSentryTags } from "./runtime";

/**
 * @description Extracts a safe request path from a request-like object.
 * @summary Uses `path`, then `url`, then `originalUrl`, defaulting to `/`;
 * strips query strings and hashes and falls back to `/`.
 * @param {DecafRequestLike | undefined} req - Request-like object.
 * @returns {string} Path without query/hash.
 */
function requestPathOf(req: DecafRequestLike | undefined): string {
  const raw = req?.path || req?.url || req?.originalUrl || "/";
  const stringValue = String(raw || "/");
  const withoutQuery = stringValue.split("?")[0].split("#")[0];
  return withoutQuery || "/";
}

/**
 * @description Extracts an uppercase HTTP method.
 * @summary Defaults to `"GET"` when missing or empty.
 * @param {DecafRequestLike | undefined} req - Request-like object.
 * @returns {string} Uppercase method.
 */
function requestMethodOf(req: DecafRequestLike | undefined): string {
  const method = req?.method;
  return typeof method === "string" && method.length
    ? method.toUpperCase()
    : "GET";
}

/**
 * @description Resolves the operation label for request instrumentation.
 * @summary Reads the named `operation` key from the request context when it is
 * a non-empty string (query/hash stripped and sanitized); otherwise sanitizes
 * `METHOD path`.
 * @param {DecafRequestContextLike | undefined} context - Request context.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @param {string} method - Uppercase HTTP method.
 * @param {string} path - Sanitized request path.
 * @returns {string} Sanitized operation label.
 */
function requestOperationOf(
  context: DecafRequestContextLike | undefined,
  sanitizer: SentrySanitizerOptions,
  method: string,
  path: string
): string {
  if (context && typeof context.getOrUndefined === "function") {
    try {
      const operation = context.getOrUndefined("operation");
      if (typeof operation === "string" && operation.length) {
        const withoutQuery = operation.split("?")[0].split("#")[0];
        return sanitizeSentryString(withoutQuery || `${method} ${path}`, sanitizer);
      }
    } catch {
      return sanitizeSentryString(`${method} ${path}`, sanitizer);
    }
  }
  return sanitizeSentryString(`${method} ${path}`, sanitizer);
}

/**
 * @description Builds sanitized request attributes from a request and context.
 * @summary Sets `decaf.request.method`, `decaf.request.path`,
 * `decaf.request.operation`, and `decaf.request.uuid` (when the context has a
 * string uuid), then merges only named context attributes from
 * {@link extractNamedContextAttributes} (user, organization/tenant, roles,
 * namespaces, verified, operation, correlationId). Raw headers, context
 * objects, tokens, and JWTs are never copied.
 * @param {DecafRequestLike | undefined} req - Request-like object.
 * @param {DecafRequestContextLike | undefined} context - Decaf request context.
 * @param {SentrySanitizerOptions} sanitizer - Effective sanitizer.
 * @returns {Record<string, unknown>} Sanitized request attributes.
 * @function buildSentryRequestAttributes
 */
export function buildSentryRequestAttributes(
  req: DecafRequestLike | undefined,
  context: DecafRequestContextLike | undefined,
  sanitizer: SentrySanitizerOptions
): Record<string, unknown> {
  const method = requestMethodOf(req);
  const path = sanitizeSentryString(requestPathOf(req), sanitizer);
  const operation = requestOperationOf(context, sanitizer, method, path);
  const attributes: Record<string, unknown> = {
    [SentryAttributes.requestMethod]: method,
    [SentryAttributes.requestPath]: path,
    [SentryAttributes.requestOperation]: operation,
  };
  if (context && typeof context.uuid === "string" && context.uuid.length) {
    attributes[SentryAttributes.requestUuid] = sanitizeSentryString(
      context.uuid,
      sanitizer
    );
  }
  const authAttributes = extractNamedContextAttributes(context, sanitizer);
  Object.assign(attributes, authAttributes);
  return attributes;
}

/**
 * @description Builds tag values from request attributes.
 * @summary Keeps primitive `decaf.*` values and comma-joins primitive arrays.
 * @param {Record<string, unknown>} attributes - Sanitized request attributes.
 * @returns {Record<string, unknown>} Tag map.
 */
function tagsFromRequestAttributes(
  attributes: Record<string, unknown>
): Record<string, unknown> {
  const tags: Record<string, unknown> = {};
  Object.entries(attributes).forEach(([key, value]) => {
    if (!key.startsWith("decaf.")) return;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      tags[key] = value;
      return;
    }
    if (
      Array.isArray(value) &&
      value.every(
        (entry) =>
          typeof entry === "string" ||
          typeof entry === "number" ||
          typeof entry === "boolean"
      )
    ) {
      tags[key] = value.join(",");
    }
  });
  return tags;
}

/**
 * @description Instruments a request with Sentry tags and a breadcrumb only.
 * @summary Sets `decaf.*` tags unless `setTags === false`, and adds a
 * breadcrumb (category `options.category` or `"http"`, type `options.type` or
 * `"http"`, level `info`, message `options.message` or sanitized `METHOD path`)
 * unless `addBreadcrumb === false`. It never captures exceptions; server error
 * capture remains with the application's exception filter/logger.
 * @param {SentryRuntimeLike} runtime - Target Sentry runtime.
 * @param {Record<string, unknown>} attributes - Sanitized request attributes.
 * @param {SentryRequestInstrumentationOptions & {message?: string, category?: string, type?: string}} [options] - Instrumentation options.
 * @returns {void}
 * @function instrumentSentryRequest
 */
export function instrumentSentryRequest(
  runtime: SentryRuntimeLike,
  attributes: Record<string, unknown>,
  options?: SentryRequestInstrumentationOptions & {
    message?: string;
    category?: string;
    type?: string;
  }
): void {
  if (options?.setTags !== false) {
    setSentryTags(runtime, tagsFromRequestAttributes(attributes));
  }
  if (options?.addBreadcrumb !== false) {
    const method = attributes[SentryAttributes.requestMethod];
    const path = attributes[SentryAttributes.requestPath];
    addSentryBreadcrumb(runtime, {
      category: options?.category || "http",
      type: options?.type || "http",
      level: "info",
      message:
        options?.message ||
        sanitizeSentryString(
          `${String(method || "GET")} ${String(path || "/")}`,
          {}
        ),
      data: { ...attributes },
    });
  }
}

/**
 * @description Records the response status as tags and a breadcrumb only.
 * @summary Accepts a numeric or numeric-string status and ignores invalid ones.
 * Updates `decaf.*` tags with `decaf.response.status` unless `setTags ===
 * false`, and adds an `http` breadcrumb unless `addBreadcrumb === false` with
 * level `error` (>= 500), `warning` (>= 400), or `info` and message
 * `HTTP <code>`. Never captures exceptions.
 * @param {SentryRuntimeLike} runtime - Target Sentry runtime.
 * @param {Record<string, unknown>} attributes - Request attributes to extend.
 * @param {unknown} status - Response status code.
 * @param {SentryRequestInstrumentationOptions} [options] - Instrumentation options.
 * @returns {void}
 * @function addSentryResponseStatus
 */
export function addSentryResponseStatus(
  runtime: SentryRuntimeLike,
  attributes: Record<string, unknown>,
  status: unknown,
  options?: SentryRequestInstrumentationOptions
): void {
  const statusCode =
    typeof status === "number"
      ? status
      : typeof status === "string" && status.length
        ? Number(status)
        : undefined;
  if (statusCode === undefined || Number.isNaN(statusCode)) return;
  const nextAttributes = {
    ...attributes,
    [SentryAttributes.responseStatus]: statusCode,
  };
  if (options?.setTags !== false) {
    setSentryTags(runtime, tagsFromRequestAttributes(nextAttributes));
  }
  if (options?.addBreadcrumb !== false) {
    addSentryBreadcrumb(runtime, {
      category: "http",
      type: "http",
      level: statusCode >= 500 ? "error" : statusCode >= 400 ? "warning" : "info",
      message: `HTTP ${statusCode}`,
      data: nextAttributes,
    });
  }
}

