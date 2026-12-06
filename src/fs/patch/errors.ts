import { InternalError } from "@decaf-ts/db-decorators";

/**
 * Stable machine-readable patch failure codes.
 */
export type PatchErrorCode =
  | "PATCH_SYNTAX"
  | "PATCH_MISMATCH"
  | "PATCH_NOT_FOUND"
  | "PATCH_ALREADY_EXISTS"
  | "PATCH_NOT_TEXT"
  | "PATCH_PATH_ESCAPE"
  | "PATCH_SAME_TARGET"
  | "PATCH_IO";

/**
 * Base error for patch parsing and application failures.
 */
export class PatchError extends InternalError {
  readonly patchCode: PatchErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    msg: string | Error | unknown,
    patchCode: PatchErrorCode,
    name = "PatchError",
    code = 500,
    details: Record<string, unknown> = {}
  ) {
    super(msg, name, code);
    this.name = name;
    this.patchCode = patchCode;
    this.details = details;
  }
}

/**
 * Syntax failure with a one-based line in the original patch input.
 */
export class PatchParseError extends PatchError {
  readonly lineNumber: number;
  readonly reason: string;

  constructor(lineNumber: number, reason: string) {
    super(
      `Invalid patch at line ${lineNumber}: ${reason}`,
      "PATCH_SYNTAX",
      "PatchParseError",
      400,
      { lineNumber, reason }
    );
    this.lineNumber = lineNumber;
    this.reason = reason;
  }
}

/**
 * Application failure carrying the failing path and, for hunk mismatches, the
 * structured hunk detail produced by the matcher.
 */
export class PatchApplyError extends PatchError {
  readonly path: string | undefined;
  readonly hunkLineNumber: number | undefined;
  readonly stage: "context" | "oldLines" | undefined;
  readonly pattern: string[] | undefined;

  constructor(
    msg: string,
    patchCode: PatchErrorCode,
    details: {
      path?: string;
      hunkLineNumber?: number;
      stage?: "context" | "oldLines";
      pattern?: string[];
    } = {},
    code = 500
  ) {
    super(msg, patchCode, "PatchApplyError", code, details);
    this.path = details.path;
    this.hunkLineNumber = details.hunkLineNumber;
    this.stage = details.stage;
    this.pattern = details.pattern;
  }
}
