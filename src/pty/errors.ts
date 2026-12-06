import { InternalError } from "@decaf-ts/db-decorators";

/**
 * Stable string codes carried by {@link PtyError}.
 */
export type PtyErrorCode =
  | "PTY_INVALID"
  | "PTY_NO_BACKEND"
  | "PTY_NO_SESSION"
  | "PTY_FOREIGN_SESSION"
  | "PTY_SESSION_CLOSED"
  | "PTY_SEND_ACTIVE"
  | "PTY_SPAWN_FAILED"
  | "PTY_CLEANUP_FAILED";

/**
 * Structured failure raised by the persistent PTY seam.
 *
 * The numeric HTTP-style `code` mirrors the other integration errors while
 * `ptyCode` carries the stable machine-readable discriminator callers and tools
 * can switch on.
 */
export class PtyError extends InternalError {
  readonly ptyCode: PtyErrorCode;

  constructor(
    msg: string | Error,
    ptyCode: PtyErrorCode = "PTY_INVALID",
    code = 500
  ) {
    super(msg, "PtyError", code);
    this.name = "PtyError";
    this.ptyCode = ptyCode;
  }
}

/** Raised when a spawn argument fails validation. */
export class PtyValidationError extends PtyError {
  constructor(msg: string | Error) {
    super(msg, "PTY_INVALID", 400);
    this.name = "PtyValidationError";
  }
}

/** Raised when a backend cannot start the requested program. */
export class PtySpawnError extends PtyError {
  readonly sessionId: string;

  constructor(sessionId: string, msg: string | Error) {
    super(msg, "PTY_SPAWN_FAILED", 500);
    this.name = "PtySpawnError";
    this.sessionId = sessionId;
  }
}
