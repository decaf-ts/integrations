/**
 * Atomic multi-file patch application. Every operation is validated and its
 * resulting content computed in memory before anything is written, so a
 * malformed patch or an unmatched hunk leaves the filesystem unchanged. A
 * commit failure rolls already-written targets back to their originals.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { applyHunks } from "./apply";
import { PatchApplyError, PatchParseError } from "./errors";
import { parsePatch } from "./parse";
import type {
  PatchApplyFailure,
  PatchApplyOptions,
  PatchApplyResult,
  PatchFileOutcome,
  PatchOperation,
} from "./types";

function isPathInside(root: string, target: string): boolean {
  const relationship = relative(resolve(root), resolve(target));
  return (
    relationship.length === 0 ||
    (!relationship.startsWith("..") && !isAbsolute(relationship))
  );
}

function resolveWithin(root: string, requested: string): string {
  const target = resolve(root, requested);
  if (!isPathInside(root, target)) {
    throw new PatchApplyError(
      `Patch path "${requested}" escapes the workspace root "${root}"`,
      "PATCH_PATH_ESCAPE",
      { path: requested },
      403
    );
  }
  return target;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function relativeTo(root: string, target: string): string {
  const rel = relative(root, target);
  return rel.length === 0 ? "." : rel;
}

function failure(
  phase: PatchApplyFailure["phase"],
  code: string,
  message: string,
  extra: Partial<PatchApplyFailure> = {}
): PatchApplyFailure {
  return { ok: false, phase, code, message, ...extra };
}

/**
 * Apply a patch (structured or unified) to files under a root atomically.
 * @param root - confinement root; paths resolve inside it.
 * @param patch - patch text.
 * @param options - optional byte cap and cancellation signal.
 * @returns a commit with per-file outcomes, or a structured failure with no
 * filesystem changes.
 */
export async function applyPatchFile(
  root: string,
  patch: string,
  options: Partial<PatchApplyOptions> = {}
): Promise<PatchApplyResult> {
  const rootAbs = resolve(root);
  const maxBytes = options.maxBytes;
  const signal = options.signal;

  let operations: PatchOperation[];
  try {
    operations = parsePatch(patch);
  } catch (error) {
    if (error instanceof PatchParseError) {
      return failure("syntax", error.patchCode, error.message, {
        lineNumber: error.lineNumber,
      });
    }
    throw error;
  }

  const originals = new Map<string, Buffer | null>();
  const overlay = new Map<string, string | null>();
  const families = new Map<string, PatchFileOutcome>();

  const readOriginal = async (absolute: string): Promise<Buffer | null> => {
    if (originals.has(absolute)) return originals.get(absolute) ?? null;
    let buffer: Buffer | null;
    try {
      buffer = await readFile(absolute);
    } catch (error) {
      if (isMissing(error)) buffer = null;
      else {
        throw new PatchApplyError(
          `Unable to read "${absolute}": ${
            error instanceof Error ? error.message : String(error)
          }`,
          "PATCH_IO",
          { path: absolute }
        );
      }
    }
    originals.set(absolute, buffer);
    return buffer;
  };

  const current = async (absolute: string): Promise<string | null> => {
    if (overlay.has(absolute)) return overlay.get(absolute) ?? null;
    const buffer = await readOriginal(absolute);
    if (buffer === null) return null;
    if (buffer.includes(0)) {
      throw new PatchApplyError(
        `Cannot patch binary file "${absolute}"`,
        "PATCH_NOT_TEXT",
        { path: absolute },
        415
      );
    }
    return buffer.toString("utf8").replace(/\r\n/gu, "\n");
  };

  const guardBytes = (absolute: string, content: string): void => {
    if (maxBytes === undefined) return;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > maxBytes) {
      throw new PatchApplyError(
        `Patched content for "${absolute}" exceeds the ${maxBytes} byte limit`,
        "PATCH_IO",
        { path: absolute },
        413
      );
    }
  };

  try {
    for (const operation of operations) {
      const absolute = resolveWithin(rootAbs, operation.path);
      const rel = relativeTo(rootAbs, absolute);
      if (operation.kind === "add") {
        const existing = await current(absolute);
        if (existing !== null) {
          return failure(
            "apply",
            "PATCH_ALREADY_EXISTS",
            `Cannot add "${rel}": file already exists`,
            { path: rel, hunkLineNumber: operation.lineNumber }
          );
        }
        guardBytes(absolute, operation.content);
        overlay.set(absolute, operation.content);
        families.set(absolute, {
          kind: "add",
          path: absolute,
          relativePath: rel,
          bytes: Buffer.byteLength(operation.content, "utf8"),
        });
        continue;
      }
      if (operation.kind === "delete") {
        const existing = await current(absolute);
        if (existing === null) {
          return failure(
            "apply",
            "PATCH_NOT_FOUND",
            `Cannot delete "${rel}": file does not exist`,
            { path: rel, hunkLineNumber: operation.lineNumber }
          );
        }
        overlay.set(absolute, null);
        families.set(absolute, {
          kind: "delete",
          path: absolute,
          relativePath: rel,
          bytes: 0,
        });
        continue;
      }

      // update or move
      const existing = await current(absolute);
      if (existing === null) {
        return failure(
          "apply",
          "PATCH_NOT_FOUND",
          `Cannot update "${rel}": file does not exist`,
          { path: rel, hunkLineNumber: operation.lineNumber }
        );
      }
      const applied = applyHunks(existing, operation.hunks);
      if (!applied.ok) {
        return failure(
          "apply",
          "PATCH_MISMATCH",
          `Cannot patch "${rel}": hunk at patch line ${
            applied.failure.hunkLineNumber
          } (${applied.failure.stage}) does not match`,
          {
            path: rel,
            hunkLineNumber: applied.failure.hunkLineNumber,
            stage: applied.failure.stage,
            pattern: applied.failure.pattern,
          }
        );
      }
      guardBytes(absolute, applied.after);
      if (operation.moveTo !== undefined) {
        const destination = resolveWithin(rootAbs, operation.moveTo);
        if (destination === absolute) {
          return failure(
            "apply",
            "PATCH_SAME_TARGET",
            `Cannot move "${rel}" to itself`,
            { path: rel, hunkLineNumber: operation.lineNumber }
          );
        }
        const destinationExisting = await current(destination);
        if (destinationExisting !== null) {
          return failure(
            "apply",
            "PATCH_ALREADY_EXISTS",
            `Cannot move "${rel}" to "${relativeTo(
              rootAbs,
              destination
            )}": destination already exists`,
            { path: rel, hunkLineNumber: operation.lineNumber }
          );
        }
        overlay.set(destination, applied.after);
        overlay.set(absolute, null);
        families.set(absolute, {
          kind: "update",
          path: absolute,
          relativePath: rel,
          destination,
          relativeDestination: relativeTo(rootAbs, destination),
          bytes: Buffer.byteLength(applied.after, "utf8"),
        });
      } else {
        overlay.set(absolute, applied.after);
        families.set(absolute, {
          kind: "update",
          path: absolute,
          relativePath: rel,
          bytes: Buffer.byteLength(applied.after, "utf8"),
        });
      }
    }
  } catch (error) {
    if (error instanceof PatchApplyError) {
      return failure("apply", error.patchCode, error.message, {
        path: error.path,
        hunkLineNumber: error.hunkLineNumber,
        stage: error.stage,
        pattern: error.pattern,
      });
    }
    throw error;
  }

  if (signal?.aborted) {
    return failure("apply", "PATCH_IO", "Patch application was cancelled");
  }

  // Commit phase: write new content, delete removals, roll back on failure.
  const written: string[] = [];
  try {
    for (const [absolute, content] of overlay) {
      if (content === null) {
        if (originals.get(absolute) !== null) {
          await rm(absolute, { force: true });
          written.push(absolute);
        }
        continue;
      }
      await commitContent(absolute, content);
      written.push(absolute);
    }
  } catch (error) {
    await rollback(rootAbs, written, originals);
    return failure(
      "apply",
      "PATCH_IO",
      `Patch commit failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  const files = operations.map(
    (operation) =>
      families.get(resolveWithin(rootAbs, operation.path)) as PatchFileOutcome
  );
  return { ok: true, phase: "commit", files };
}

async function commitContent(absolute: string, content: string): Promise<void> {
  const directory = dirname(absolute);
  await mkdir(directory, { recursive: true });
  const temporary = join(
    directory,
    `.${randomBytes(8).toString("hex")}.patch-tmp`
  );
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, absolute);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function rollback(
  root: string,
  written: readonly string[],
  originals: Map<string, Buffer | null>
): Promise<void> {
  for (const absolute of [...written].reverse()) {
    if (!isPathInside(root, absolute)) continue;
    const original = originals.get(absolute);
    try {
      if (original === null || original === undefined) {
        await rm(absolute, { force: true });
      } else {
        await writeFile(absolute, original);
      }
    } catch {
      // Best-effort rollback; the structured failure still reports the commit error.
    }
  }
}
