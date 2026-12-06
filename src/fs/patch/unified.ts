/**
 * Standard unified-diff parser. Produces the same {@link PatchOperation} model
 * as the structured parser so both formats share one text applier.
 */

import { PatchParseError } from "./errors";
import type { PatchHunk, PatchOperation } from "./types";

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;

/** Strip a `a/` or `b/` prefix and any trailing `\t`-separated timestamp. */
export function normalizeDiffPath(raw: string): string {
  let value = raw;
  const tab = value.indexOf("\t");
  if (tab >= 0) value = value.slice(0, tab);
  value = value.trim();
  if (value === "/dev/null") return value;
  if (value.startsWith("a/") || value.startsWith("b/")) {
    value = value.slice(2);
  }
  return value;
}

interface HunkBody {
  hunk: PatchHunk;
  next: number;
  endOfFile: boolean;
}

function readHunkBody(
  lines: readonly string[],
  start: number,
  headerLine: number,
  match: RegExpExecArray
): HunkBody {
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  const hunk: PatchHunk = {
    lineNumber: headerLine,
    oldLines: [],
    newLines: [],
    isEndOfFile: false,
  };
  let oldRemaining = oldCount;
  let newRemaining = newCount;
  let index = start;
  let endOfFile = false;
  while (oldRemaining > 0 || newRemaining > 0) {
    if (index >= lines.length) {
      throw new PatchParseError(
        headerLine,
        "Unified hunk ended before its declared line counts were satisfied"
      );
    }
    const line = lines[index] as string;
    if (line.startsWith("\\")) {
      // "\ No newline at end of file" annotation: no line consumed.
      endOfFile = true;
      index += 1;
      continue;
    }
    if (line === "") {
      // Many producers omit the leading space on empty context lines.
      hunk.oldLines.push("");
      hunk.newLines.push("");
      oldRemaining -= 1;
      newRemaining -= 1;
      index += 1;
      continue;
    }
    const prefix = line[0];
    if (prefix === " ") {
      const content = line.slice(1);
      hunk.oldLines.push(content);
      hunk.newLines.push(content);
      oldRemaining -= 1;
      newRemaining -= 1;
    } else if (prefix === "-") {
      hunk.oldLines.push(line.slice(1));
      oldRemaining -= 1;
    } else if (prefix === "+") {
      hunk.newLines.push(line.slice(1));
      newRemaining -= 1;
    } else if (prefix === "\\") {
      endOfFile = true;
    } else {
      throw new PatchParseError(
        headerLine + (index - start) + 1,
        `Unexpected line inside a unified hunk: ${JSON.stringify(line)}`
      );
    }
    index += 1;
    if (oldRemaining < 0 || newRemaining < 0) {
      throw new PatchParseError(
        headerLine,
        "Unified hunk contains more lines than its header declared"
      );
    }
  }
  // A following annotation still belongs to this hunk.
  while (index < lines.length && (lines[index] as string).startsWith("\\")) {
    endOfFile = true;
    index += 1;
  }
  hunk.isEndOfFile = endOfFile;
  return { hunk, next: index, endOfFile };
}

function addedContent(hunks: readonly PatchHunk[]): string {
  const lines: string[] = [];
  for (const hunk of hunks) lines.push(...hunk.newLines);
  return lines.map((line) => `${line}\n`).join("");
}

/**
 * Parse a unified diff into file operations.
 * @param patch - the unified diff text.
 * @returns ordered file operations.
 * @throws {PatchParseError} when the diff is structurally malformed.
 */
export function parseUnifiedDiff(patch: string): PatchOperation[] {
  const lines = patch.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  const operations: PatchOperation[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] as string;
    if (line.trim() === "" || line.startsWith("diff ")) {
      index += 1;
      continue;
    }
    if (!line.startsWith("--- ")) {
      throw new PatchParseError(
        index + 1,
        `Expected a '--- ' file header, got: ${JSON.stringify(line)}`
      );
    }
    const oldPath = normalizeDiffPath(line.slice(4));
    const newHeader = lines[index + 1];
    if (newHeader === undefined || !newHeader.startsWith("+++ ")) {
      throw new PatchParseError(
        index + 2,
        "Expected a '+++ ' file header after '--- '"
      );
    }
    const newPath = normalizeDiffPath(newHeader.slice(4));
    const headerLine = index + 1;
    index += 2;
    const hunks: PatchHunk[] = [];
    while (index < lines.length) {
      const next = lines[index] as string;
      if (next.startsWith("--- ") && (lines[index + 1] ?? "").startsWith("+++ ")) {
        break;
      }
      if (next.startsWith("@@")) {
        const match = HUNK_HEADER.exec(next);
        if (!match) {
          throw new PatchParseError(index + 1, "Malformed unified hunk header");
        }
        const body = readHunkBody(lines, index + 1, index + 1, match);
        hunks.push(body.hunk);
        index = body.next;
        continue;
      }
      if (next.trim() === "" || next.startsWith("diff ")) {
        index += 1;
        continue;
      }
      throw new PatchParseError(
        index + 1,
        `Expected a '@@' hunk header or a new file header, got: ${JSON.stringify(next)}`
      );
    }
    if (oldPath === "/dev/null") {
      operations.push({
        kind: "add",
        path: newPath,
        lineNumber: headerLine,
        content: addedContent(hunks),
      });
    } else if (newPath === "/dev/null") {
      operations.push({ kind: "delete", path: oldPath, lineNumber: headerLine });
    } else if (oldPath !== newPath) {
      operations.push({
        kind: "update",
        path: oldPath,
        lineNumber: headerLine,
        moveTo: newPath,
        hunks,
      });
    } else {
      operations.push({
        kind: "update",
        path: oldPath,
        lineNumber: headerLine,
        hunks,
      });
    }
  }
  if (operations.length === 0) {
    throw new PatchParseError(1, "Unified patch contains no file sections");
  }
  return operations;
}
