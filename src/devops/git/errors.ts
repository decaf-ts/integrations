import { BadRequestError } from "@decaf-ts/db-decorators";

/**
 * @module integrations/devops/git/errors
 * @summary Error type for the local Git repository service.
 * @description Carries a stable `reason` discriminator plus the failing git
 * operation so the as-graph node can translate failures into typed graph errors.
 */
export type GitErrorCode =
  | "GIT_DIRECTORY_REQUIRED"
  | "GIT_URL_REQUIRED"
  | "GIT_MESSAGE_REQUIRED"
  | "GIT_REF_REQUIRED"
  | "GIT_OPERATION_FAILED"
  | "GIT_TIMEOUT"
  | "GIT_NOT_A_REPOSITORY";

/** Base error for all Git service failures. */
export class GitError extends BadRequestError {
  readonly reason: GitErrorCode;
  readonly operation?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    reason: GitErrorCode,
    details?: Record<string, unknown>,
    operation?: string
  ) {
    super(message);
    this.name = "GitError";
    this.reason = reason;
    this.operation = operation;
    this.details = details;
  }
}

/** Builds a {@link GitError} with its reason, optional details, and operation. */
export function gitError(
  message: string,
  reason: GitErrorCode,
  details?: Record<string, unknown>,
  operation?: string
): GitError {
  return new GitError(message, reason, details, operation);
}
