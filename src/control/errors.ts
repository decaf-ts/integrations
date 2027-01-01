import { InternalError } from "@decaf-ts/db-decorators";
import type { ControlErrorCode } from "./constants";

const STATUS_BY_CODE: Record<ControlErrorCode, number> = {
  VALIDATION: 422,
  UNKNOWN_SURFACE: 404,
  UNKNOWN_OP: 404,
  UNKNOWN_QUERY: 404,
  NOT_FOUND: 404,
  STALE_REVISION: 409,
  CONFLICT: 409,
  APPROVAL_REQUIRED: 428,
  APPROVAL_DENIED: 403,
  APPROVAL_EXPIRED: 410,
  POLICY_DENIED: 403,
  CAPABILITY_NOT_ALLOWED: 403,
  LOCAL_DEPLOYMENT_REQUIRED: 403,
  DESKTOP_SESSION_REQUIRED: 412,
  TENANT_FORBIDDEN: 403,
  CAPABILITY_UNAVAILABLE: 503,
  TIMEOUT: 504,
  CANCELLED: 408,
  RATE_LIMITED: 429,
  VERSION_UNSUPPORTED: 426,
  INTERNAL: 500,
};

const SECRET_KEY_PATTERN =
  /(token|secret|password|passwd|passphrase|credential|authorization|bearer|cookie|api[-_]?key|private[-_]?key)/i;
/**
 * @description Ordered secret-redaction patterns applied to control error text.
 * @summary Matches credentials in scalar strings and array entries using
 * scheme-agnostic, line-scoped full `Authorization`/`Proxy-Authorization`
 * header redaction (covering `Basic`, multi-parameter `Digest`, `Token`,
 * `ApiKey`, `SSWS`, `AWS4-HMAC-SHA256 ... Signature=...`, and any other scheme
 * through the end of the line), quote-aware JSON and quoted
 * `Authorization`/`Proxy-Authorization` key redaction (for example
 * `"authorization": ...` and `'proxy-authorization'=...`), pair-array header
 * redaction (for example `["Authorization", "..."]` and
 * `['authorization', ...]`), greedy URL authority credential redaction
 * replacing everything up to the last `@` with `[redacted]@` (including
 * unencoded `@` in passwords such as `https://user:p@ss@host/db` becoming
 * `https://[redacted]@host/db`), bearer tokens, inline and query secret
 * key/value pairs, provider token prefixes, JWTs, and private key blocks.
 * Patterns are cloned per call so global matching state is not shared. After
 * all patterns run, a fail-closed whole-string fallback replaces the entire
 * result with `[redacted]` when a secret keyword remains, even when other
 * patterns already matched.
 *
 * @constant
 * @type {Array<[RegExp, string]>}
 * @memberOf module:integrations.control
 */
const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]"],
  [
    /\b(?:proxy-)?authorization\s*[:=]\s*[^\r\n]+/gi,
    "[redacted]",
  ],
  [
    /["'](?:proxy-)?authorization["']\s*[:=]\s*[^\r\n]+/gi,
    "[redacted]",
  ],
  [
    /\[\s*(['"])(?:proxy-)?authorization\1\s*,\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\]\r\n]*)\s*\]/gi,
    "[redacted]",
  ],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1[redacted]@"],
  [
    /\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key)[A-Za-z0-9_-]*\s*[:=]\s*[^\s&"'`,;]+/gi,
    "[redacted]",
  ],
  [
    /[?&][A-Za-z0-9_-]*(?:token|secret|password|passwd|passphrase|api[-_]?key)=[^&\s]+/gi,
    "[redacted]",
  ],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/gi, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]"],
  [/\bwhsec_[A-Za-z0-9]{16,}\b/gi, "[redacted]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gi, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gi, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/gi, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[redacted]",
  ],
];

function redactSecretText(value: string): string {
  let redacted = value;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    const expression = new RegExp(pattern.source, pattern.flags);
    redacted = redacted.replace(expression, replacement);
  }
  return SECRET_KEY_PATTERN.test(redacted) ? "[redacted]" : redacted;
}

/**
 * @description Serialized control error information.
 * @summary Wire-safe error shape containing the control code, message, and
 * optional redacted details.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlErrorInfo {
  code: ControlErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * @description Options accepted when constructing a {@link ControlError}.
 * @summary Optional redacted details and underlying cause.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
}

/**
 * @description Envelope-shaped control error payload.
 * @summary Wraps a {@link ControlErrorInfo} under the `error` key.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlErrorPayload {
  error: ControlErrorInfo;
}

/**
 * @description Redacts secret-looking values from control error details.
 * @summary Recursively masks keys matching token, secret, password, credential,
 * authorization, cookie, API key, or private key patterns and redacts
 * secret-looking scalar strings (including array entries) such as bearer
 * tokens, scheme-agnostic line-scoped full `Authorization` and
 * `Proxy-Authorization` header values for any scheme (including `Basic`,
 * multi-parameter `Digest`, `Token`, `ApiKey`, `SSWS`, and
 * `AWS4-HMAC-SHA256 ... Signature=...`), quote-aware JSON and quoted
 * `Authorization`/`Proxy-Authorization` keys (`"authorization": ...`,
 * `'proxy-authorization'=...`), pair-array header entries
 * (`["Authorization", "..."]`, `['authorization', ...]`), URL credentials
 * (including empty-username credentials such as `redis://:pass@host`,
 * unencoded `@` in passwords where `https://user:p@ss@host/db` becomes
 * `https://[redacted]@host/db`, and other DSNs), provider token prefixes
 * (`sk_live_...`, `sk-...`, `whsec_...`, GitHub/AWS/Google/Slack keys, JWTs,
 * and private key blocks), inline `key=value` pairs, and query parameters.
 * When any secret keyword remains after pattern redaction, a fail-closed
 * whole-string fallback replaces the entire scalar with `[redacted]`, even
 * when other patterns already matched. Circular references are replaced with
 * `"[circular]"`, and non-sensitive values are left intact.
 *
 * @param {Record<string, unknown> | undefined} details Details object to redact.
 * @param {WeakSet<object>} [seen] Internal cycle-detection set.
 * @returns {Record<string, unknown> | undefined} Redacted copy, or `undefined`
 * when no details were provided.
 * @function redactControlDetails
 * @memberOf module:integrations.control
 */
export function redactControlDetails(
  details: Record<string, unknown> | undefined,
  seen: WeakSet<object> = new WeakSet()
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  if (seen.has(details)) return { redacted: "[circular]" };
  seen.add(details);
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      output[key] = "[redacted]";
      continue;
    }
    if (Array.isArray(value)) {
      output[key] = value.map((entry) => {
        if (entry && typeof entry === "object") {
          if (seen.has(entry)) return "[circular]";
          return redactControlDetails(
            entry as Record<string, unknown>,
            seen
          );
        }
        return typeof entry === "string"
          ? redactSecretText(entry)
          : entry;
      });
      continue;
    }
    if (value && typeof value === "object") {
      output[key] = redactControlDetails(
        value as Record<string, unknown>,
        seen
      );
      continue;
    }
    output[key] =
      typeof value === "string" ? redactSecretText(value) : value;
  }
  return output;
}

/**
 * @description Structured error thrown by control protocol operations.
 * @summary Extends the Decaf `InternalError` with a canonical
 * {@link ControlErrorCode}, an HTTP status mapped from that code, a redacted
 * message and details (including URL credentials such as `redis://:pass@host`
 * and passwords containing unencoded `@` such as `https://user:p@ss@host/db`,
 * scheme-agnostic line-scoped full `Authorization`/`Proxy-Authorization` header
 * values for any scheme including `Basic`, multi-parameter `Digest`, `Token`,
 * `ApiKey`, `SSWS`, and `AWS4-HMAC-SHA256 ... Signature=...`, quote-aware JSON
 * and quoted `Authorization`/`Proxy-Authorization` key redaction, pair-array
 * header redaction such as `["Authorization", "..."]`, provider token prefixes
 * such as `sk_live_...` and `sk-...`, broader key/value secrets, and a
 * fail-closed whole-string fallback that replaces the entire redacted scalar
 * with `[redacted]` when a secret keyword remains even after other patterns
 * matched), and serialization helpers.
 *
 * @class ControlError
 * @extends InternalError
 * @memberOf module:integrations.control
 */
export class ControlError extends InternalError {
  readonly controlCode: ControlErrorCode;
  readonly errorCode: ControlErrorCode;
  readonly details?: Record<string, unknown>;

  /**
   * @description Creates a control error, redacting secret-looking values in
   * the message and optional details.
   * @param {ControlErrorCode} code Canonical control error code.
   * @param {string | Error} message Error message or wrapped error.
   * @param {ControlErrorOptions} [options] Optional details and cause.
   */
  constructor(
    code: ControlErrorCode,
    message: string | Error,
    options: ControlErrorOptions = {}
  ) {
    const rawMessage =
      typeof message === "string"
        ? message
        : message && typeof message.message === "string"
          ? message.message
          : String(message);
    super(
      redactSecretText(rawMessage),
      "ControlError",
      STATUS_BY_CODE[code] ?? 500
    );
    this.name = "ControlError";
    this.controlCode = code;
    this.errorCode = code;
    if (options.details !== undefined) {
      this.details = redactControlDetails(options.details);
    }
    if (options.cause !== undefined) {
      (this as unknown as { cause?: unknown }).cause = options.cause;
    }
  }

  /**
   * @description Converts the error to its wire-safe information shape.
   * @returns {ControlErrorInfo} Code, message, and optional redacted details.
   */
  toInfo(): ControlErrorInfo {
    const info: ControlErrorInfo = {
      code: this.controlCode,
      message: this.message,
    };
    if (this.details !== undefined) info.details = this.details;
    return info;
  }

  /**
   * @description Converts the error to an envelope payload.
   * @returns {ControlErrorPayload} Payload wrapping {@link ControlError.toInfo}.
   */
  toPayload(): ControlErrorPayload {
    return { error: this.toInfo() };
  }

  /**
   * @description JSON serialization hook.
   * @returns {ControlErrorPayload} Same payload as {@link ControlError.toPayload}.
   */
  toJSON(): ControlErrorPayload {
    return this.toPayload();
  }
}

/**
 * @description Type guard for {@link ControlError}.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value is a {@link ControlError} instance.
 * @function isControlError
 * @memberOf module:integrations.control
 */
export function isControlError(value: unknown): value is ControlError {
  return value instanceof ControlError;
}

/**
 * @description Creates a {@link ControlError}.
 * @summary Convenience factory that constructs an error with a redacted
 * message and optional redacted details, applying the same credential,
 * scheme-agnostic line-scoped `Authorization`/`Proxy-Authorization` header,
 * quote-aware JSON/quoted `Authorization`/`Proxy-Authorization` key, pair-array
 * header, greedy URL-authority (including unencoded `@` in passwords), token
 * redaction, and fail-closed whole-string fallback (applied to the redacted
 * output even when other patterns matched) as {@link ControlError}.
 *
 * @param {ControlErrorCode} code Canonical control error code.
 * @param {string} message Human-readable error message.
 * @param {Record<string, unknown>} [details] Optional redacted details.
 * @returns {ControlError} Newly constructed control error.
 * @function controlError
 * @memberOf module:integrations.control
 */
export function controlError(
  code: ControlErrorCode,
  message: string,
  details?: Record<string, unknown>
): ControlError {
  return new ControlError(code, message, details ? { details } : {});
}

/**
 * @description Coerces an unknown thrown value into a {@link ControlError}.
 * @summary Returns control errors unchanged and wraps other values with the
 * fallback code, preserving the original value as the cause.
 *
 * @param {unknown} error Value to normalize.
 * @param {ControlErrorCode} [fallbackCode] Code used for non-control errors.
 * @param {string} [fallbackMessage] Message used for non-string non-Error values.
 * @returns {ControlError} Normalized control error.
 * @function toControlError
 * @memberOf module:integrations.control
 */
export function toControlError(
  error: unknown,
  fallbackCode: ControlErrorCode = "INTERNAL",
  fallbackMessage = "control operation failed"
): ControlError {
  if (isControlError(error)) return error;
  if (error instanceof Error) {
    return new ControlError(fallbackCode, error, { cause: error });
  }
  return new ControlError(
    fallbackCode,
    typeof error === "string" ? error : redactSecretText(fallbackMessage),
    { cause: error }
  );
}

/**
 * @description Converts an unknown error into wire-safe error information.
 * @param {unknown} error Value to normalize and serialize.
 * @returns {ControlErrorInfo} Normalized error information.
 * @function controlErrorInfo
 * @memberOf module:integrations.control
 */
export function controlErrorInfo(error: unknown): ControlErrorInfo {
  return toControlError(error).toInfo();
}

/**
 * @description Asserts a condition, throwing a {@link ControlError} on failure.
 * @param {unknown} condition Condition to test for truthiness.
 * @param {ControlErrorCode} code Error code used when the condition fails.
 * @param {string} message Error message used when the condition fails.
 * @param {Record<string, unknown>} [details] Optional error details.
 * @returns {void}
 * @function assertControl
 * @memberOf module:integrations.control
 */
export function assertControl(
  condition: unknown,
  code: ControlErrorCode,
  message: string,
  details?: Record<string, unknown>
): asserts condition {
  if (!condition) {
    throw controlError(code, message, details);
  }
}
