import { isAbsolute, relative, sep } from "node:path";
import { SearchExecutionError } from "./errors";
import type { GrepMatch } from "./types";

function readMatchPath(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as { text?: unknown; bytes?: unknown };
  if (typeof candidate.text === "string") return candidate.text;
  if (typeof candidate.bytes === "string") {
    return Buffer.from(candidate.bytes, "base64").toString("utf8");
  }
  return undefined;
}

function malformed(detail: string): SearchExecutionError {
  return new SearchExecutionError(
    `grep received malformed ripgrep --json output (${detail})`
  );
}

export function parseGrepJson(stdout: string): GrepMatch[] {
  const matches: GrepMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw malformed("a line is not JSON");
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw malformed("a record is not an object");
    }
    const record = parsed as { type?: unknown; data?: unknown };
    if (record.type !== "match") continue;
    if (typeof record.data !== "object" || record.data === null) {
      throw malformed("a match record has no data");
    }
    const data = record.data as {
      path?: unknown;
      line_number?: unknown;
      lines?: unknown;
    };
    const path = readMatchPath(data.path);
    if (path === undefined) throw malformed("a match record has no path");
    if (typeof data.line_number !== "number") {
      throw malformed("a match record has no line number");
    }
    if (typeof data.lines !== "object" || data.lines === null) {
      throw malformed("a match record has no line content");
    }
    const lines = data.lines as { text?: unknown; bytes?: unknown };
    let text: string;
    if (typeof lines.text === "string") {
      text = lines.text.replace(/\r?\n$/, "");
    } else if (typeof lines.bytes === "string") {
      text = "(line is not valid UTF-8)";
    } else {
      throw malformed("a match record has neither line text nor bytes");
    }
    matches.push({ path, lineNumber: data.line_number, line: text });
  }
  return matches;
}

export function previewLine(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let kept = "";
  let used = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > maxBytes) break;
    kept += character;
    used += size;
  }
  return `${kept} (line truncated)`;
}

export function sortGlobPaths(paths: readonly string[]): string[] {
  return [...paths].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  );
}

export function sortGrepMatches(matches: readonly GrepMatch[]): GrepMatch[] {
  return [...matches].sort((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1;
    if (left.lineNumber !== right.lineNumber) {
      return left.lineNumber - right.lineNumber;
    }
    return left.line < right.line ? -1 : left.line > right.line ? 1 : 0;
  });
}

export function toWorkdirRelative(path: string, workdir: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(workdir, path);
  if (rel.length === 0) return ".";
  if (rel === ".." || rel.startsWith(`..${sep}`)) return path;
  return rel;
}
