/**
 * Serializable patch syntax and structured application results. Paths remain
 * unresolved here; the applier resolves them against a workspace root.
 */

/**
 * One contiguous update hunk produced by either the Codex-style structured
 * parser or the unified-diff parser.
 */
export interface PatchHunk {
  /** One-based input line containing the marker or first implicit hunk line. */
  lineNumber: number;
  /** Optional search anchor (structured `@@ context` only). */
  context?: string;
  /** Context plus removed lines, without patch prefixes or line endings. */
  oldLines: string[];
  /** Context plus added lines, without patch prefixes or line endings. */
  newLines: string[];
  /** Whether `*** End of File` follows this hunk. */
  isEndOfFile: boolean;
}

/** Create a file; added lines joined with LF and terminated by LF. */
export interface PatchAddOperation {
  kind: "add";
  path: string;
  lineNumber: number;
  content: string;
}

/** Delete a file. */
export interface PatchDeleteOperation {
  kind: "delete";
  path: string;
  lineNumber: number;
}

/** Update a file; an optional destination path turns the update into a move. */
export interface PatchUpdateOperation {
  kind: "update";
  path: string;
  lineNumber: number;
  moveTo?: string;
  hunks: PatchHunk[];
}

/** Ordered file operation produced by a patch parser. */
export type PatchOperation =
  | PatchAddOperation
  | PatchDeleteOperation
  | PatchUpdateOperation;

/** The first hunk whose anchor or old lines could not be located. */
export interface HunkApplyFailure {
  /** One-based line of the failing hunk in the patch input. */
  hunkLineNumber: number;
  /** The failed anchor or old-content search. */
  stage: "context" | "oldLines";
  /** Zero-based sequential search cursor. */
  searchStart: number;
  /** Original anchor or old lines that were searched for. */
  pattern: string[];
}

/** Complete new text or a structured match failure; failures never carry text. */
export type ApplyHunksResult =
  | { ok: true; after: string }
  | { ok: false; failure: HunkApplyFailure };

/** Which stage of the atomic applier produced a failure. */
export type PatchApplyPhase = "syntax" | "apply";

/** How one file was mutated by a successful patch. */
export interface PatchFileOutcome {
  kind: PatchOperation["kind"];
  /** Absolute path of the mutated source file. */
  path: string;
  /** Workspace-relative path of the mutated source file. */
  relativePath: string;
  /** Absolute destination path for a move. */
  destination?: string;
  /** Workspace-relative destination path for a move. */
  relativeDestination?: string;
  /** Byte length of the final content for add/update operations. */
  bytes: number;
}

/** Successful atomic application: every operation committed. */
export interface PatchApplySuccess {
  ok: true;
  phase: "commit";
  files: PatchFileOutcome[];
}

/** Structured failure: no file was changed. */
export interface PatchApplyFailure {
  ok: false;
  phase: PatchApplyPhase;
  /** Stable machine-readable failure code. */
  code: string;
  message: string;
  /** One-based patch input line for syntax failures. */
  lineNumber?: number;
  /** Workspace-relative path of the failing operation. */
  path?: string;
  /** One-based patch input line of the failing hunk. */
  hunkLineNumber?: number;
  /** Which hunk search failed. */
  stage?: "context" | "oldLines";
  /** Original pattern that failed to match. */
  pattern?: string[];
}

/** Result of applying a complete patch to a filesystem root. */
export type PatchApplyResult = PatchApplySuccess | PatchApplyFailure;

/** Options for the atomic file applier. */
export interface PatchApplyOptions {
  /** Confinement root; operation paths resolve inside it. */
  root: string;
  /** Maximum bytes allowed for any single resulting file. */
  maxBytes?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}
