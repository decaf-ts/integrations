import { BadRequestError } from "@decaf-ts/db-decorators";

/**
 * @module integrations/devops/ssh/errors
 * @summary Error type for the SSH command service.
 * @description Carries a stable `reason` discriminator so the as-graph node can
 * translate connection, authentication, timeout, and command failures into
 * typed graph errors.
 */
export type SshErrorCode =
  | "SSH_CONFIG_REQUIRED"
  | "SSH_CONNECTION_FAILED"
  | "SSH_AUTH_FAILED"
  | "SSH_COMMAND_FAILED"
  | "SSH_TIMEOUT"
  | "SSH_NOT_CONNECTED"
  | "SSH_DRIVER_MISSING";

/** Base error for all SSH service failures. */
export class SshError extends BadRequestError {
  readonly reason: SshErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    reason: SshErrorCode,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "SshError";
    this.reason = reason;
    this.details = details;
  }
}

/** Builds an {@link SshError} with its reason and optional details. */
export function sshError(
  message: string,
  reason: SshErrorCode,
  details?: Record<string, unknown>
): SshError {
  return new SshError(message, reason, details);
}
