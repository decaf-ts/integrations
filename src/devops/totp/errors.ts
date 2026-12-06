import { BadRequestError } from "@decaf-ts/db-decorators";

/**
 * @module integrations/devops/totp/errors
 * @summary Error type for the TOTP (RFC 6238) service.
 * @description Carries a stable `reason` discriminator so callers (and the
 * as-graph node) can translate a failure into a typed graph error without
 * matching on message text.
 */
export type TotpErrorCode =
  | "TOTP_SECRET_REQUIRED"
  | "TOTP_SECRET_INVALID"
  | "TOTP_TOKEN_INVALID"
  | "TOTP_DIGITS_INVALID"
  | "TOTP_PERIOD_INVALID"
  | "TOTP_ALGORITHM_UNSUPPORTED"
  | "TOTP_URI_INVALID";

/** Base error for all TOTP service failures. */
export class TotpError extends BadRequestError {
  readonly reason: TotpErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    reason: TotpErrorCode,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "TotpError";
    this.reason = reason;
    this.details = details;
  }
}

/** Builds a {@link TotpError} with its reason and optional details. */
export function totpError(
  message: string,
  reason: TotpErrorCode,
  details?: Record<string, unknown>
): TotpError {
  return new TotpError(message, reason, details);
}
