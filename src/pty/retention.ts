import type { PtyReadRequest, PtyReadResult } from "./types";

/** Default number of scrollback lines retained per session. */
export const DEFAULT_SCROLLBACK_LINES = 10_000;
/** Default number of raw UTF-8 bytes retained per session. */
export const DEFAULT_SCROLLBACK_MAX_BYTES = 4 * 1024 * 1024;
/** Default maximum bytes returned by one read or screen snapshot. */
export const DEFAULT_MAX_READ_BYTES = 256 * 1024;

/**
 * Keep the newest UTF-8 bytes of `text` without splitting a code point.
 *
 * @param text - source text.
 * @param maxBytes - positive byte bound.
 * @returns the retained tail and whether anything was dropped.
 */
export function utf8Tail(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const chars = Array.from(text);
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const next = Buffer.byteLength(chars[start - 1], "utf8");
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  return { text: chars.slice(start).join(""), truncated: start > 0 };
}

/**
 * Keep the oldest UTF-8 bytes of `text` without splitting a code point.
 *
 * @param text - source text.
 * @param maxBytes - positive byte bound.
 * @returns the retained head and whether anything was dropped.
 */
export function utf8Head(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const chars = Array.from(text);
  let bytes = 0;
  let end = 0;
  while (end < chars.length) {
    const next = Buffer.byteLength(chars[end], "utf8");
    if (bytes + next > maxBytes) break;
    bytes += next;
    end += 1;
  }
  return { text: chars.slice(0, end).join(""), truncated: end < chars.length };
}

function lineBytes(line: string): number {
  return Buffer.byteLength(line, "utf8") + 1;
}

/**
 * Line-oriented bounded output buffer for raw PTY scrollback.
 *
 * Complete lines are retained in chronological order; the trailing partial
 * line is kept separately so paging never invents a newline. Oldest lines are
 * evicted when either the line or byte bound is exceeded.
 */
export class BoundedLineBuffer {
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private lines: string[] = [];
  private partial = "";
  private bytes = 0;
  private dropped = false;

  constructor(maxBytes: number, maxLines: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError("scrollbackMaxBytes must be a positive safe integer");
    }
    if (!Number.isSafeInteger(maxLines) || maxLines <= 0) {
      throw new RangeError("scrollbackLines must be a positive safe integer");
    }
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
  }

  get truncated(): boolean {
    return this.dropped;
  }

  append(text: string): void {
    if (text.length === 0) return;
    let combined = this.partial + text;
    this.partial = "";
    let newline = combined.indexOf("\n");
    while (newline !== -1) {
      let line = combined.slice(0, newline);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.pushLine(line);
      combined = combined.slice(newline + 1);
      newline = combined.indexOf("\n");
    }
    this.partial = combined;
    this.enforceBounds();
  }

  private pushLine(line: string): void {
    this.lines.push(line);
    this.bytes += lineBytes(line);
  }

  private enforceBounds(): void {
    while (
      this.lines.length + (this.partial.length > 0 ? 1 : 0) > this.maxLines ||
      this.bytes + lineBytes(this.partial) > this.maxBytes
    ) {
      if (this.lines.length === 0) {
        // A single oversized partial line is cut from the oldest bytes instead
        // of dropping the newest output the caller is waiting for.
        const head = utf8Head(this.partial, Math.max(1, this.maxBytes - 1));
        if (head.truncated) {
          this.partial = head.text;
          this.dropped = true;
          return;
        }
        break;
      }
      const removed = this.lines.shift() as string;
      this.bytes -= lineBytes(removed);
      this.dropped = true;
    }
  }

  /** Total logical lines, including the trailing partial line. */
  get totalLines(): number {
    return this.lines.length + (this.partial.length > 0 ? 1 : 0);
  }

  /** Full retained text in chronological order. */
  snapshot(): string {
    const all =
      this.partial.length > 0
        ? [...this.lines, this.partial]
        : [...this.lines];
    return all.join("\n");
  }

  private page(offset: number, count: number): string[] {
    const total = this.totalLines;
    const end = Math.max(0, total - offset);
    const begin = Math.max(0, end - count);
    const selected = this.lines.slice(
      Math.min(begin, this.lines.length),
      Math.min(end, this.lines.length)
    );
    if (this.partial.length > 0 && end > this.lines.length) {
      selected.push(this.partial);
    }
    return selected;
  }

  /**
   * Read one newest-relative page.
   *
   * @param request - optional offset, count, and byte bound.
   * @returns the bounded page and pagination metadata.
   */
  read(request: PtyReadRequest = {}): PtyReadResult {
    const offset = request.offset ?? 0;
    const count = request.count ?? 500;
    const maxBytes = request.maxBytes;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError("read offset must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new RangeError("read count must be a positive safe integer");
    }
    const totalLines = this.totalLines;
    if (offset >= totalLines) {
      return {
        text: "",
        totalLines,
        lineBegin: offset,
        lineEnd: offset,
        truncated: this.truncated,
      };
    }
    const selected = this.page(offset, count);
    let text = selected.join("\n");
    let truncated = this.truncated;
    if (maxBytes !== undefined) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError(
          "read maxBytes must be a positive safe integer"
        );
      }
      const bounded = utf8Tail(text, maxBytes);
      text = bounded.text;
      truncated = truncated || bounded.truncated;
    }
    const returnedLines =
      text.length === 0 ? 0 : text.split("\n").length;
    return {
      text,
      totalLines,
      lineBegin: offset,
      lineEnd: offset + returnedLines,
      truncated,
    };
  }
}
