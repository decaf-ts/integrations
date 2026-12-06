/**
 * Patch parsing and application: Codex-style structured patches and standard
 * unified diffs share one hunk applier, with structured failures and an atomic
 * multi-file commit that leaves targets unchanged on any failure.
 */
export * from "./types";
export * from "./errors";
export { applyHunks } from "./apply";
export { parsePatch, parseStructuredPatch, isStructuredPatch, isUnifiedPatch } from "./parse";
export { parseUnifiedDiff, normalizeDiffPath } from "./unified";
export { applyPatchFile } from "./applyFiles";
