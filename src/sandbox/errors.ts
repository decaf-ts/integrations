import { InternalError } from "@decaf-ts/db-decorators";
import type { ConfinedSandboxMode } from "./types";

export const SANDBOX_UNAVAILABLE = "SANDBOX_UNAVAILABLE";
export const SANDBOX_INVALID = "SANDBOX_INVALID";
export const SANDBOX_INVALID_ROOT = "SANDBOX_INVALID_ROOT";
export const SANDBOX_PREPARATION_FAILED = "SANDBOX_PREPARATION_FAILED";
export const SANDBOX_INVALID_TEMP_ROOT = "SANDBOX_INVALID_TEMP_ROOT";

export type SandboxErrorCode =
  | typeof SANDBOX_UNAVAILABLE
  | typeof SANDBOX_INVALID
  | typeof SANDBOX_INVALID_ROOT
  | typeof SANDBOX_PREPARATION_FAILED
  | typeof SANDBOX_INVALID_TEMP_ROOT
  | "SANDBOX_ESCALATION_INVALID_ARGUMENT"
  | "SANDBOX_ESCALATION_UNAVAILABLE"
  | "SANDBOX_ESCALATION_REJECTED"
  | "SANDBOX_ESCALATION_CANCELLED"
  | "SANDBOX_RUNNER_FAILED";

export class SandboxError extends InternalError {
  readonly sandboxCode: SandboxErrorCode;

  constructor(
    msg: string | Error,
    sandboxCode: SandboxErrorCode = SANDBOX_INVALID,
    code = 500
  ) {
    super(msg, sandboxCode, code);
    this.name = "SandboxError";
    this.sandboxCode = sandboxCode;
  }
}

export class SandboxValidationError extends SandboxError {
  constructor(msg: string | Error) {
    super(msg, SANDBOX_INVALID, 400);
    this.name = "SandboxValidationError";
  }
}

export class SandboxUnavailableError extends SandboxError {
  readonly mode: ConfinedSandboxMode;

  constructor(mode: ConfinedSandboxMode, detail?: string) {
    super(
      `sandbox mode "${mode}" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. `
        + "Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), "
        + "or configure an ACL restricted-token runner (Windows) - otherwise switch the consumer to danger-full-access."
        + (detail === undefined ? "" : ` Runner failure: ${detail}`),
      SANDBOX_UNAVAILABLE,
      503
    );
    this.name = "SandboxUnavailableError";
    this.mode = mode;
  }
}

export class SandboxInvalidRootError extends SandboxError {
  readonly path: string;
  readonly subject: string;

  constructor(
    path: string,
    detail: string,
    subject = "additional writable directory"
  ) {
    super(
      `Invalid ${subject} ${JSON.stringify(path)}: ${detail}`,
      SANDBOX_INVALID_ROOT,
      400
    );
    this.name = "SandboxInvalidRootError";
    this.path = path;
    this.subject = subject;
  }
}

export class SandboxPreparationError extends SandboxError {
  readonly preparationCode:
    | typeof SANDBOX_PREPARATION_FAILED
    | typeof SANDBOX_INVALID_TEMP_ROOT;

  constructor(
    message: string,
    preparationCode:
      | typeof SANDBOX_PREPARATION_FAILED
      | typeof SANDBOX_INVALID_TEMP_ROOT,
    options?: ErrorOptions
  ) {
    super(message, preparationCode, 500);
    this.name = "SandboxPreparationError";
    this.preparationCode = preparationCode;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export class SandboxRunnerFailureError extends SandboxError {
  readonly detail: string;
  readonly runner: string;

  constructor(runner: string, detail: string) {
    super(
      `sandbox runner ${JSON.stringify(runner)} failed before executing the command: ${detail}`,
      "SANDBOX_RUNNER_FAILED",
      502
    );
    this.name = "SandboxRunnerFailureError";
    this.detail = detail;
    this.runner = runner;
  }
}

export type SandboxEscalationErrorCode =
  | "SANDBOX_ESCALATION_INVALID_ARGUMENT"
  | "SANDBOX_ESCALATION_UNAVAILABLE"
  | "SANDBOX_ESCALATION_REJECTED"
  | "SANDBOX_ESCALATION_CANCELLED";

export class SandboxEscalationError extends SandboxError {
  readonly escalationCode: SandboxEscalationErrorCode;

  constructor(message: string, escalationCode: SandboxEscalationErrorCode) {
    super(message, escalationCode, 403);
    this.name = "SandboxEscalationError";
    this.escalationCode = escalationCode;
  }
}

export function isSandboxUnavailable(error: unknown): boolean {
  return (
    error instanceof SandboxUnavailableError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { sandboxCode?: unknown }).sandboxCode === SANDBOX_UNAVAILABLE)
  );
}
