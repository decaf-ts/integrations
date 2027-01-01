import { controlError } from "./errors";
import type { ControlCursor, ControlHandle, ControlRevision } from "./types";

const KIND_PATTERN = /^[a-z][a-z0-9_-]*$/;
const HANDLE_PATTERN = /^s:([a-z][a-z0-9_-]*):(.+)$/;
const CURSOR_PATTERN = /^c:([a-z][a-z0-9_-]*):([A-Za-z0-9_-]+)$/;
const EVENT_CURSOR_PATTERN = /^e_(\d+)$/;

/**
 * @description Validates a control identifier kind.
 * @summary Kind identifiers must be lowercase, start with a letter, and contain
 * only lowercase letters, digits, `_`, or `-`.
 *
 * @param {string} kind Kind identifier to validate.
 * @param {string} [label] Name used in the validation error message.
 * @returns {void}
 * @throws {ControlError} With code `VALIDATION` when the kind is invalid.
 * @function assertValidKind
 * @memberOf module:integrations.control
 */
export function assertValidKind(kind: string, label = "kind"): void {
  if (typeof kind !== "string" || !KIND_PATTERN.test(kind)) {
    throw controlError(
      "VALIDATION",
      `${label} must match ${KIND_PATTERN.source}`,
      { kind }
    );
  }
}

/**
 * @description Creates a typed control handle.
 * @summary Produces the canonical `s:<kind>:<id>` handle format.
 *
 * @param {string} kind Valid lowercase handle kind.
 * @param {string} id Non-empty identifier without whitespace.
 * @returns {ControlHandle} Canonical handle string.
 * @throws {ControlError} With code `VALIDATION` when kind or id is invalid.
 * @function createHandle
 * @memberOf module:integrations.control
 */
export function createHandle(kind: string, id: string): ControlHandle {
  assertValidKind(kind, "handle kind");
  if (typeof id !== "string" || id.length === 0 || /\s/.test(id)) {
    throw controlError("VALIDATION", "handle id must be a non-empty string without whitespace", {
      id,
    });
  }
  return `s:${kind}:${id}`;
}

/**
 * @description Type guard for a control handle string.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value matches the `s:<kind>:<id>` format.
 * @function isControlHandle
 * @memberOf module:integrations.control
 */
export function isControlHandle(value: unknown): value is ControlHandle {
  return typeof value === "string" && HANDLE_PATTERN.test(value);
}

/**
 * @description Parses a control handle into its kind and identifier.
 * @param {string} handle Handle string to parse.
 * @returns {Object} Parsed kind and id (`{ kind, id }`).
 * @throws {ControlError} With code `VALIDATION` when the handle is invalid.
 * @function parseHandle
 * @memberOf module:integrations.control
 */
export function parseHandle(handle: string): { kind: string; id: string } {
  const match = typeof handle === "string" ? HANDLE_PATTERN.exec(handle) : null;
  if (!match) {
    throw controlError("VALIDATION", "invalid control handle", { handle });
  }
  return { kind: match[1], id: match[2] };
}

/**
 * @description Creates a typed, URL-safe control cursor.
 * @summary Encodes the value with base64url and prefixes it as `c:<kind>:<value>`.
 *
 * @param {string} kind Valid lowercase cursor kind.
 * @param {string | number} value Cursor value to encode.
 * @returns {ControlCursor} Canonical cursor string.
 * @throws {ControlError} With code `VALIDATION` when the kind is invalid.
 * @function createCursor
 * @memberOf module:integrations.control
 */
export function createCursor(kind: string, value: string | number): ControlCursor {
  assertValidKind(kind, "cursor kind");
  const encoded = Buffer.from(String(value), "utf8").toString("base64url");
  return `c:${kind}:${encoded}`;
}

/**
 * @description Type guard for a control cursor string.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value matches the `c:<kind>:<value>` format.
 * @function isControlCursor
 * @memberOf module:integrations.control
 */
export function isControlCursor(value: unknown): value is ControlCursor {
  return typeof value === "string" && CURSOR_PATTERN.test(value);
}

/**
 * @description Parses a control cursor into its kind and decoded value.
 * @param {ControlCursor} cursor Cursor string to parse.
 * @returns {Object} Parsed kind and UTF-8 value (`{ kind, value }`).
 * @throws {ControlError} With code `VALIDATION` when the cursor is invalid.
 * @function parseCursor
 * @memberOf module:integrations.control
 */
export function parseCursor(cursor: ControlCursor): { kind: string; value: string } {
  const match = typeof cursor === "string" ? CURSOR_PATTERN.exec(cursor) : null;
  if (!match) {
    throw controlError("VALIDATION", "invalid control cursor", { cursor });
  }
  return {
    kind: match[1],
    value: Buffer.from(match[2], "base64url").toString("utf8"),
  };
}

/**
 * @description Creates an event cursor from a sequence number.
 * @param {number} seq Non-negative integer event sequence.
 * @returns {ControlCursor} Cursor in the `e_<seq>` format.
 * @throws {ControlError} With code `VALIDATION` when seq is invalid.
 * @function createEventCursor
 * @memberOf module:integrations.control
 */
export function createEventCursor(seq: number): ControlCursor {
  if (!Number.isInteger(seq) || seq < 0) {
    throw controlError("VALIDATION", "event sequence must be a non-negative integer", {
      seq,
    });
  }
  return `e_${seq}`;
}

/**
 * @description Type guard for an event cursor string.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value matches the `e_<seq>` format.
 * @function isEventCursor
 * @memberOf module:integrations.control
 */
export function isEventCursor(value: unknown): value is ControlCursor {
  return typeof value === "string" && EVENT_CURSOR_PATTERN.test(value);
}

/**
 * @description Parses an event cursor into its sequence number.
 * @param {ControlCursor} cursor Event cursor in the `e_<seq>` format.
 * @returns {number} Safe non-negative integer sequence number.
 * @throws {ControlError} With code `VALIDATION` when the cursor is malformed or
 * out of range.
 * @function parseEventCursor
 * @memberOf module:integrations.control
 */
export function parseEventCursor(cursor: ControlCursor): number {
  const match = typeof cursor === "string" ? EVENT_CURSOR_PATTERN.exec(cursor) : null;
  if (!match) {
    throw controlError("VALIDATION", "invalid event cursor", { cursor });
  }
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq)) {
    throw controlError("VALIDATION", "event cursor is out of range", { cursor });
  }
  return seq;
}

/**
 * @description Options for cursor-based pagination.
 * @summary Configures page size, cursor, and cursor scope kind.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface PaginateOptions {
  limit?: number;
  cursor?: ControlCursor;
  kind?: string;
}

/**
 * @description Cursor-paginated result page.
 * @template T Item type contained in the page.
 * @summary Carries page items, counts, total size, and an optional next cursor.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface PageResult<T> {
  items: T[];
  count: number;
  total: number;
  next?: ControlCursor;
}

/**
 * @description Slices a collection using control cursors.
 * @summary Validates the limit and cursor scope, returns the requested page, and
 * attaches a next cursor when more items remain.
 *
 * @template T Item type being paginated.
 * @param {readonly T[]} items Full collection to paginate.
 * @param {PaginateOptions} [options] Pagination options.
 * @returns {PageResult<T>} Page of items with counts and optional next cursor.
 * @throws {ControlError} With code `VALIDATION` when limit or cursor is invalid.
 * @function paginate
 * @memberOf module:integrations.control
 */
export function paginate<T>(
  items: readonly T[],
  options: PaginateOptions = {}
): PageResult<T> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw controlError("VALIDATION", "limit must be a positive integer", { limit });
  }
  let offset = 0;
  if (options.cursor !== undefined) {
    const parsed = parseCursor(options.cursor);
    if (parsed.kind !== (options.kind ?? "page")) {
      throw controlError("VALIDATION", "cursor kind does not match pagination scope", {
        cursor: options.cursor,
      });
    }
    offset = Number(parsed.value);
    if (!Number.isInteger(offset) || offset < 0) {
      throw controlError("VALIDATION", "cursor offset is invalid", {
        cursor: options.cursor,
      });
    }
  }
  const end = Math.min(items.length, offset + limit);
  const page = items.slice(offset, end);
  const result: PageResult<T> = {
    items: page,
    count: page.length,
    total: items.length,
  };
  if (end < items.length) {
    result.next = createCursor(options.kind ?? "page", end);
  }
  return result;
}

/**
 * @description Computes the next revision number.
 * @param {ControlRevision} current Non-negative integer revision.
 * @returns {ControlRevision} Incremented revision.
 * @throws {ControlError} With code `VALIDATION` when current is invalid.
 * @function nextRevision
 * @memberOf module:integrations.control
 */
export function nextRevision(current: ControlRevision): ControlRevision {
  if (!Number.isInteger(current) || current < 0) {
    throw controlError("VALIDATION", "revision must be a non-negative integer", {
      current,
    });
  }
  return current + 1;
}

/**
 * @description Result of comparing an expected revision with the current one.
 * @summary Reports whether the revision matched and, when stale, includes the
 * expected and current values with code `STALE_REVISION`.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface RevisionCheck {
  ok: boolean;
  expected?: ControlRevision;
  current: ControlRevision;
  code?: "STALE_REVISION";
}

/**
 * @description Checks an optional expected revision against the current one.
 * @param {ControlRevision | undefined | null} expected Expected revision; omitted
 * or null always succeeds.
 * @param {ControlRevision} current Current revision.
 * @returns {RevisionCheck} Comparison result.
 * @throws {ControlError} With code `VALIDATION` when a revision is invalid.
 * @function checkRevision
 * @memberOf module:integrations.control
 */
export function checkRevision(
  expected: ControlRevision | undefined | null,
  current: ControlRevision
): RevisionCheck {
  if (!Number.isInteger(current) || current < 0) {
    throw controlError("VALIDATION", "current revision must be a non-negative integer", {
      current,
    });
  }
  if (expected === undefined || expected === null) {
    return { ok: true, current };
  }
  if (!Number.isInteger(expected) || expected < 0) {
    throw controlError("VALIDATION", "expected revision must be a non-negative integer", {
      expected,
    });
  }
  if (expected !== current) {
    return { ok: false, expected, current, code: "STALE_REVISION" };
  }
  return { ok: true, expected, current };
}

/**
 * @description Asserts that an expected revision matches the current revision.
 * @param {ControlRevision | undefined | null} expected Expected revision.
 * @param {ControlRevision} current Current revision.
 * @returns {void}
 * @throws {ControlError} With code `STALE_REVISION` on mismatch or `VALIDATION`
 * on invalid revision values.
 * @function assertRevision
 * @memberOf module:integrations.control
 */
export function assertRevision(
  expected: ControlRevision | undefined | null,
  current: ControlRevision
): void {
  const result = checkRevision(expected, current);
  if (!result.ok) {
    throw controlError("STALE_REVISION", "revision does not match current revision", {
      expected: result.expected,
      current: result.current,
    });
  }
}

/**
 * @description Reports whether a revision strictly advances.
 * @param {ControlRevision} previous Previous revision.
 * @param {ControlRevision} next Candidate next revision.
 * @returns {boolean} `true` when both are valid non-negative integers and next
 * is greater than previous.
 * @function isRevisionMonotonic
 * @memberOf module:integrations.control
 */
export function isRevisionMonotonic(
  previous: ControlRevision,
  next: ControlRevision
): boolean {
  return (
    Number.isInteger(previous) &&
    Number.isInteger(next) &&
    previous >= 0 &&
    next > previous
  );
}

/**
 * @description Asserts that a revision strictly advances.
 * @param {ControlRevision} previous Previous revision.
 * @param {ControlRevision} next Candidate next revision.
 * @returns {void}
 * @throws {ControlError} With code `CONFLICT` when the revision does not advance.
 * @function assertMonotonicRevision
 * @memberOf module:integrations.control
 */
export function assertMonotonicRevision(
  previous: ControlRevision,
  next: ControlRevision
): void {
  if (!isRevisionMonotonic(previous, next)) {
    throw controlError("CONFLICT", "revision must advance monotonically", {
      previous,
      next,
    });
  }
}
