import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  assertMonotonicRevision,
  assertRevision,
  assertValidKind,
  checkRevision,
  createCursor,
  createEventCursor,
  createHandle,
  isControlCursor,
  isControlHandle,
  isEventCursor,
  isRevisionMonotonic,
  nextRevision,
  paginate,
  parseCursor,
  parseEventCursor,
  parseHandle,
} from "../../../src/control";

describe("control handles, cursors and pagination", () => {
  it("creates and parses s:<kind>:<id> handles", () => {
    const handle = createHandle("session", "abc-123");
    expect(handle).toBe("s:session:abc-123");
    expect(isControlHandle(handle)).toBe(true);
    expect(isControlHandle("session")).toBe(false);
    expect(isControlHandle(12)).toBe(false);
    expect(parseHandle(handle)).toEqual({ kind: "session", id: "abc-123" });

    expect(() => createHandle("Session", "abc")).toThrow(ControlError);
    expect(() => createHandle("1session", "abc")).toThrow(ControlError);
    expect(() => createHandle("session", "")).toThrow(ControlError);
    expect(() => createHandle("session", "a b")).toThrow(ControlError);
    expect(() => parseHandle("bad")).toThrow(ControlError);
    let thrown: unknown;
    try {
      parseHandle("bad");
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");
    expect(assertValidKind).toBeDefined();
    expect(() => assertValidKind("ok-kind_1")).not.toThrow();
    expect(() => assertValidKind("Bad")).toThrow(ControlError);
  });

  it("encodes and decodes pagination cursors as base64url", () => {
    const cursor = createCursor("page", 10);
    expect(cursor.startsWith("c:page:")).toBe(true);
    expect(isControlCursor(cursor)).toBe(true);
    expect(isControlCursor("c:page:")).toBe(false);
    expect(isControlCursor("e_1")).toBe(false);
    expect(parseCursor(cursor)).toEqual({ kind: "page", value: "10" });
    expect(parseCursor(createCursor("items", "abc"))).toEqual({
      kind: "items",
      value: "abc",
    });
    expect(() => parseCursor("not-a-cursor")).toThrow(ControlError);
    expect(() => createCursor("Bad", 1)).toThrow(ControlError);
  });

  it("creates and parses event cursors of the form e_<n>", () => {
    expect(createEventCursor(0)).toBe("e_0");
    expect(createEventCursor(42)).toBe("e_42");
    expect(isEventCursor("e_42")).toBe(true);
    expect(isEventCursor("e_-1")).toBe(false);
    expect(isEventCursor("c:page:MQ")).toBe(false);
    expect(parseEventCursor("e_42")).toBe(42);
    expect(() => createEventCursor(-1)).toThrow(ControlError);
    expect(() => createEventCursor(1.5)).toThrow(ControlError);
    expect(() => createEventCursor("2" as unknown as number)).toThrow(ControlError);
    expect(() => parseEventCursor("nope")).toThrow(ControlError);
    expect(() => parseEventCursor("e_999999999999999999999")).toThrow(
      ControlError
    );
  });

  it("paginates items with next cursors and validates limits", () => {
    const items = [1, 2, 3, 4, 5];
    const first = paginate(items, { limit: 2 });
    expect(first).toEqual({
      items: [1, 2],
      count: 2,
      total: 5,
      next: createCursor("page", 2),
    });
    expect(parseCursor(first.next as string)).toEqual({
      kind: "page",
      value: "2",
    });

    const second = paginate(items, { limit: 2, cursor: first.next });
    expect(second).toEqual({
      items: [3, 4],
      count: 2,
      total: 5,
      next: createCursor("page", 4),
    });
    const last = paginate(items, { limit: 2, cursor: second.next });
    expect(last).toEqual({ items: [5], count: 1, total: 5 });
    expect(last.next).toBeUndefined();

    const custom = paginate(items, { limit: 3, kind: "items" });
    expect(custom.next).toBe(createCursor("items", 3));
    expect(() => paginate(items, { limit: 1, cursor: custom.next })).toThrow(
      ControlError
    );

    expect(paginate(items, { limit: 100 }).next).toBeUndefined();
    expect(paginate(items, { limit: 10, cursor: createCursor("page", 10) })).toEqual({
      items: [],
      count: 0,
      total: 5,
    });
    expect(() => paginate(items, { limit: 0 })).toThrow(ControlError);
    expect(() => paginate(items, { limit: -1 })).toThrow(ControlError);
    expect(() => paginate(items, { limit: 1.5 })).toThrow(ControlError);
    expect(() => paginate(items, { cursor: "bad" })).toThrow(ControlError);
    expect(() =>
      paginate(items, { cursor: createCursor("page", "not-a-number") })
    ).toThrow(ControlError);
    expect(() =>
      paginate(items, { cursor: createCursor("page", "-1") })
    ).toThrow(ControlError);
  });

  it("handles expect.rev checks with STALE_REVISION", () => {
    expect(checkRevision(undefined, 3)).toEqual({ ok: true, current: 3 });
    expect(checkRevision(null, 3)).toEqual({ ok: true, current: 3 });
    expect(checkRevision(3, 3)).toEqual({
      ok: true,
      expected: 3,
      current: 3,
    });
    expect(checkRevision(2, 3)).toEqual({
      ok: false,
      expected: 2,
      current: 3,
      code: "STALE_REVISION",
    });

    expect(() => assertRevision(undefined, 3)).not.toThrow();
    expect(() => assertRevision(3, 3)).not.toThrow();
    let thrown: unknown;
    try {
      assertRevision(2, 3);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("STALE_REVISION");
    expect((thrown as ControlError).details).toEqual({
      expected: 2,
      current: 3,
    });
    expect(() => checkRevision(1, -1)).toThrow(ControlError);
    expect(() => checkRevision(-1, 1)).toThrow(ControlError);
    expect(() => checkRevision(1.5, 1)).toThrow(ControlError);
  });

  it("maintains monotonic revisions", () => {
    expect(nextRevision(0)).toBe(1);
    expect(nextRevision(4)).toBe(5);
    expect(() => nextRevision(-1)).toThrow(ControlError);
    expect(() => nextRevision(1.5)).toThrow(ControlError);

    expect(isRevisionMonotonic(1, 2)).toBe(true);
    expect(isRevisionMonotonic(1, 1)).toBe(false);
    expect(isRevisionMonotonic(2, 1)).toBe(false);
    expect(isRevisionMonotonic(-1, 0)).toBe(false);
    expect(isRevisionMonotonic(1.5, 2)).toBe(false);

    expect(() => assertMonotonicRevision(1, 2)).not.toThrow();
    let thrown: unknown;
    try {
      assertMonotonicRevision(2, 2);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("CONFLICT");
  });
});
