import { RESERVED_LOG_META_KEYS } from "@decaf-ts/logging";
import type { SentryLevelMapping } from "./types";

/**
 * @description Stable identifier used by the Decaf Sentry integration.
 * @summary The transport `id`, persistence-observer `id`, and default
 * deduplication key registered by the Sentry integration.
 * @constant
 * @type {string}
 */
export const SentryIntegrationId = "decaf-sentry";

/**
 * @description Default redaction marker emitted by the Sentry sanitizer.
 * @summary Matches the default `@decaf-ts/logging` redaction replacement so
 * logging-redacted values pass through the last-mile sanitizer unchanged.
 * @constant
 * @type {string}
 */
export const SentryDefaultRedactionReplacement = "[REDACTED]";

/**
 * @description Placeholder for values that could not be read or serialized.
 * @summary Replaces throwing getters, invalid dates, and failed conversions in
 * sanitized payloads.
 * @constant
 * @type {string}
 */
export const SentryUnreadableValue = "[Unreadable]";

/**
 * @description Placeholder for cyclic references encountered while sanitizing.
 * @summary Replaces an object reference already visited in the current
 * sanitization walk.
 * @constant
 * @type {string}
 */
export const SentryCircularValue = "[Circular]";

/**
 * @description Placeholder for values beyond the sanitizer depth limit.
 * @summary Replaces values nested at or beyond the configured `maxDepth`
 * (default `12`).
 * @constant
 * @type {string}
 */
export const SentryMaxDepthValue = "[MaxDepth]";

/**
 * @description Placeholder for binary payloads.
 * @summary Replaces `ArrayBuffer` and typed-array views so binary blobs are not
 * attached to Sentry events.
 * @constant
 * @type {string}
 */
export const SentryBinaryValue = "[Binary]";

/**
 * @description Default list of structured attribute keys treated as sensitive.
 * @summary Normalized case-insensitively with non-alphanumeric characters
 * stripped. A configured key of at least four normalized characters also
 * matches keys that start with or end with it. Override with
 * {@link SentrySanitizerOptions.keys}.
 * @constant
 * @type {readonly string[]}
 */
export const SentrySensitiveKeys: readonly string[] = [
  "password",
  "passwd",
  "pass",
  "passphrase",
  "passwordHash",
  "secret",
  "secretKey",
  "clientSecret",
  "token",
  "jwt",
  "pwd",
  "session",
  "sessionId",
  "accessToken",
  "refreshToken",
  "idToken",
  "authToken",
  "sessionToken",
  "apiKey",
  "x-api-key",
  "privateKey",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "credential",
  "credentials",
];

/**
 * @description Default regular-expression sources for sensitive string values.
 * @summary Applied with the `gi` flags to messages, metadata strings, stack
 * traces, and error text. Covers `Bearer`/`Basic`/`Token` prefixes and
 * `authorization`, `cookie`, `set-cookie`, password, secret, token, and API-key
 * assignments. Override with {@link SentrySanitizerOptions.patterns}.
 * @constant
 * @type {readonly string[]}
 */
export const SentrySensitivePatterns: readonly string[] = [
  "\\b(?:Bearer|Basic|Token)\\s+[^\\s,;\"'}]+",
  "\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\b",
  "(?<![A-Za-z0-9])[\"']?(?:proxy[_-]?authorization|authorization|cookie|set[_-]?cookie)[\"']?\\s*[:=]\\s*(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|[^\\n}]+)",
  "(?<![A-Za-z0-9])[\"']?(?:password[_-]?hash|passphrase|password|passwd|pwd|pass|client[_-]?secret|secret[_-]?key|private[_-]?key|credential|credentials|secret|jwt|session[_-]?id|session|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|token|api[_-]?key|apikey)[\"']?\\s*[:=]\\s*(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|[^\\s&,;}\\]]+)",
];

/**
 * @description Keys stripped from the top level of sanitized metadata objects.
 * @summary Contains the logging engine's `RESERVED_LOG_META_KEYS` envelope keys
 * plus `__proto__`, `toJSON`, `constructor`, and `prototype` so user metadata
 * can never override engine-owned record fields or pollute prototypes.
 * @constant
 * @type {ReadonlySet<string>}
 */
export const SentryReservedKeys: ReadonlySet<string> = new Set([
  ...Array.from(RESERVED_LOG_META_KEYS),
  "__proto__",
  "toJSON",
  "constructor",
  "prototype",
]);

/**
 * @description A5.4 level mapping from decaf log levels to Sentry loggers.
 * @summary `fatal` maps to Sentry `fatal` and captures exceptions; `critical`
 * and `error` map to `error` and capture exceptions; `warn` maps to `warn`;
 * `info` to `info`; `verbose` and `debug` to `debug`; `trace` and `silly` to
 * `trace`; `benchmark` to `debug`. Only the three error-class levels set
 * `capture: true`. The original decaf level is always preserved in the
 * `decaf.level` attribute. Unlisted levels fall back to `{ logger: "info",
 * capture: false }` in {@link mapDecafLevelToSentry}.
 * @constant
 * @type {Record<string, SentryLevelMapping>}
 */
export const SentryLevelMap: Record<string, SentryLevelMapping> = {
  benchmark: { logger: "debug", capture: false },
  fatal: { logger: "fatal", capture: true },
  critical: { logger: "error", capture: true },
  error: { logger: "error", capture: true },
  warn: { logger: "warn", capture: false },
  info: { logger: "info", capture: false },
  verbose: { logger: "debug", capture: false },
  debug: { logger: "debug", capture: false },
  trace: { logger: "trace", capture: false },
  silly: { logger: "trace", capture: false },
};

/**
 * @description Numeric Sentry/OpenTelemetry span status for a successful span.
 * @summary Passed to `span.setStatus({ code })` when a transactional method
 * resolves or returns.
 * @constant
 * @type {number}
 */
export const SentrySpanStatusOk = 1;

/**
 * @description Numeric Sentry/OpenTelemetry span status for a failed span.
 * @summary Passed with an error message to `span.setStatus({ code, message })`
 * when a transactional method throws or rejects.
 * @constant
 * @type {number}
 */
export const SentrySpanStatusError = 2;

/**
 * @description Canonical `decaf.*` Sentry attribute and tag names.
 * @summary Maps decaf record fields, named context values, transactional span
 * data, and request instrumentation onto stable `decaf.*` attributes. Keys are
 * grouped as: logging (`level`, `context`, `correlation_id`, `error_code`,
 * `error_name`, `stack`, `action`, `action_code`, `user`, `tenant`, `app`,
 * `reconstructed`); transaction spans (`object`, `method`, `model`,
 * `organization`, `operation`, `transaction_lock`, `transaction.outcome`);
 * request instrumentation (`request.uuid`, `request.method`, `request.path`,
 * `request.operation`, `response.status`, `route`); and named auth/identity
 * (`id`, `roles`, `namespaces`, `verified`).
 * @constant
 * @typedef {Object} SentryAttributeKeys
 * @property {string} level - Original decaf log level.
 * @property {string} context - Joined logger context segments.
 * @property {string} correlationId - Record/context correlation id (`decaf.correlation_id`).
 * @property {string} errorCode - Decaf error code.
 * @property {string} errorName - Sanitized error name.
 * @property {string} stack - Sanitized stack trace when no live `Error` is attached.
 * @property {string} action - Decaf action name.
 * @property {string} actionCode - Decaf action code.
 * @property {string} user - Named user identity.
 * @property {string} tenant - Named organization/tenant identity.
 * @property {string} app - Logged application name.
 * @property {string} reconstructed - Marks an exception reconstructed from serialized fields.
 * @property {string} object - Owner object/class name.
 * @property {string} method - Method name.
 * @property {string} organization - Named organization identity.
 * @property {string} operation - Operation name.
 * @property {string} transactionLock - Context transaction-lock type name.
 * @property {string} transactionOutcome - `commit` or `error` transaction outcome.
 * @property {string} requestUuid - Request context uuid.
 * @property {string} requestMethod - HTTP method.
 * @property {string} requestPath - Sanitized request path without query/hash.
 * @property {string} requestOperation - Operation name or `METHOD path`.
 * @property {string} responseStatus - Numeric response status code.
 * @property {string} route - Route identifier.
 * @property {string} model - Model/table name.
 * @property {string} id - Entity identifier.
 * @property {string} roles - Named roles list.
 * @property {string} namespaces - Named namespaces list.
 * @property {string} verified - Whether the context is verified.
 */
export const SentryAttributes = {
  level: "decaf.level",
  context: "decaf.context",
  correlationId: "decaf.correlation_id",
  errorCode: "decaf.error_code",
  errorName: "decaf.error_name",
  stack: "decaf.stack",
  action: "decaf.action",
  actionCode: "decaf.action_code",
  user: "decaf.user",
  tenant: "decaf.tenant",
  app: "decaf.app",
  reconstructed: "decaf.reconstructed",
  object: "decaf.object",
  method: "decaf.method",
  organization: "decaf.organization",
  operation: "decaf.operation",
  transactionLock: "decaf.transaction_lock",
  transactionOutcome: "decaf.transaction.outcome",
  requestUuid: "decaf.request.uuid",
  requestMethod: "decaf.request.method",
  requestPath: "decaf.request.path",
  requestOperation: "decaf.request.operation",
  responseStatus: "decaf.response.status",
  route: "decaf.route",
  model: "decaf.model",
  id: "decaf.id",
  roles: "decaf.roles",
  namespaces: "decaf.namespaces",
  verified: "decaf.verified",
} as const;

/**
 * @description Named context keys allowed to contribute auth/identity attributes.
 * @summary Used by request instrumentation and the persistence observer to
 * extract only explicitly named values from a Decaf context. Raw context
 * objects, headers, tokens, and JWTs are never copied.
 * @constant
 * @type {readonly string[]}
 */
export const DecafAuthKeys = [
  "user",
  "organization",
  "roles",
  "namespaces",
  "verified",
] as const;
