import { InternalError } from "@decaf-ts/db-decorators";

export type WebErrorCode =
  | "WEB_INVALID_URL"
  | "WEB_BLOCKED_URL"
  | "WEB_REDIRECT_BLOCKED"
  | "WEB_UNSUPPORTED_CONTENT_TYPE"
  | "WEB_FETCH_TOO_LARGE"
  | "WEB_FETCH_TIMEOUT"
  | "WEB_ABORTED"
  | "WEB_INVALID_PROVIDER"
  | "WEB_DUPLICATE_PROVIDER"
  | "WEB_PROVIDER_CONFIGURED_MISSING"
  | "WEB_PROVIDER_CONFIGURED_UNAVAILABLE"
  | "WEB_PROVIDER_AMBIGUOUS"
  | "WEB_PROVIDER_UNAVAILABLE"
  | "WEB_PROVIDER_ERROR"
  | "WEB_PROVIDER_CREDENTIAL_MISSING"
  | "WEB_DISPOSED";

export interface WebErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
}

function httpStatusFor(code: WebErrorCode): number {
  switch (code) {
    case "WEB_INVALID_URL":
    case "WEB_INVALID_PROVIDER":
    case "WEB_PROVIDER_CONFIGURED_MISSING":
    case "WEB_PROVIDER_CONFIGURED_UNAVAILABLE":
      return 400;
    case "WEB_BLOCKED_URL":
    case "WEB_REDIRECT_BLOCKED":
      return 403;
    case "WEB_PROVIDER_UNAVAILABLE":
      return 404;
    case "WEB_DUPLICATE_PROVIDER":
    case "WEB_PROVIDER_AMBIGUOUS":
      return 409;
    case "WEB_FETCH_TOO_LARGE":
      return 413;
    case "WEB_UNSUPPORTED_CONTENT_TYPE":
      return 415;
    case "WEB_ABORTED":
    case "WEB_DISPOSED":
      return 499;
    case "WEB_FETCH_TIMEOUT":
      return 504;
    default:
      return 500;
  }
}

export class WebError extends InternalError {
  readonly webCode: WebErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    webCode: WebErrorCode,
    message: string,
    options: WebErrorOptions = {}
  ) {
    super(message, "WebError", httpStatusFor(webCode));
    this.name = "WebError";
    this.webCode = webCode;
    if (options.details !== undefined) this.details = options.details;
    if (options.cause !== undefined) (this as any).cause = options.cause;
  }
}

export function isWebError(value: unknown): value is WebError {
  return value instanceof WebError;
}
