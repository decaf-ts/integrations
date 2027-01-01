import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  DEFAULT_CONTROL_LIMITS,
  enforceResultLimit,
  estimateResultBytes,
  projectResult,
  projectResultWithMeta,
  serializeResultBytes,
} from "../../../src/control";

describe("control result projection", () => {
  it("projects whitelisted top-level and dotted fields", () => {
    const source = {
      id: 1,
      name: "widget",
      secret: "hidden",
      profile: { email: "a@example.com", token: "hidden" },
    };
    const projected = projectResultWithMeta(source, {
      fields: ["id", "profile.email", "missing.path"],
    });
    expect(projected.result).toEqual({
      id: 1,
      profile: { email: "a@example.com" },
    });
    expect(projected.view).toBe("compact");
    expect(projected.truncated).toBe(false);
    expect(projected.bytes).toBe(serializeResultBytes(projected.result));
    expect(projectResult(source, { fields: ["id"] })).toEqual({ id: 1 });
  });

  it("projects fields from arrays, including selected array fields", () => {
    const rows = [
      { id: 1, name: "a", extra: true },
      { id: 2, name: "b", extra: false },
    ];
    expect(projectResult(rows, { fields: ["id"] })).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(
      projectResult({ items: rows, total: 2 }, { fields: ["items"] })
    ).toEqual({ items: rows });
    expect(projectResult([1, 2, 3], { fields: ["id"] })).toEqual([1, 2, 3]);
  });

  it("validates view and fields options", () => {
    for (const view of ["compact", "summary", "full"] as const) {
      expect(projectResultWithMeta({ ok: true }, { view }).view).toBe(view);
    }
    expect(() =>
      projectResultWithMeta({}, { view: "bogus" as unknown as "compact" })
    ).toThrow(ControlError);
    expect(() =>
      projectResultWithMeta({}, { fields: ["ok", ""] })
    ).toThrow(ControlError);
    expect(() =>
      projectResultWithMeta({}, { fields: "ok" as unknown as string[] })
    ).toThrow(ControlError);
    expect(() =>
      projectResultWithMeta({}, { maxResultBytes: 0 })
    ).toThrow(ControlError);
    expect(() =>
      projectResultWithMeta({}, { maxResultBytes: -5 })
    ).toThrow(ControlError);
    expect(() =>
      projectResultWithMeta({}, { maxResultBytes: 1.5 })
    ).toThrow(ControlError);
  });

  it("prunes unserializable values in compact/summary views but keeps full", () => {
    const when = new Date("2024-01-01T00:00:00.000Z");
    const value = {
      name: "x",
      skip: undefined,
      count: 2n,
      when,
      fn: () => 1,
    };
    const compact = projectResultWithMeta(value, { view: "compact" });
    expect(compact.result).toEqual({
      name: "x",
      count: "2",
      when: "2024-01-01T00:00:00.000Z",
    });
    const summary = projectResultWithMeta(value, { view: "summary" });
    expect(summary.result).toEqual(compact.result);

    const fullValue = {
      name: "x",
      skip: undefined,
      when,
      fn: () => 1,
    };
    const full = projectResultWithMeta(fullValue, { view: "full" });
    expect((full.result as unknown as { when: unknown }).when).toBe(when);
    expect((full.result as unknown as { skip?: unknown }).skip).toBeUndefined();
    expect(full.result).toBe(fullValue);
  });

  it("replaces circular references in compact projections", () => {
    const node: Record<string, unknown> = { name: "node" };
    node.self = node;
    const projected = projectResultWithMeta(node);
    expect(projected.result).toEqual({
      name: "node",
      self: "[circular]",
    });
  });

  it("enforces maxResultBytes by truncating arrays with truncated:true", () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: index,
      label: `item-${index}`,
    }));
    const projected = projectResultWithMeta(rows, { maxResultBytes: 80 });
    expect(projected.truncated).toBe(true);
    expect(Array.isArray(projected.result)).toBe(true);
    const result = projected.result as unknown[];
    expect(result.length).toBeLessThan(rows.length);
    expect(projected.bytes).toBeLessThanOrEqual(80);
    expect(projected.bytes).toBe(serializeResultBytes(projected.result));
    expect(projectResult(rows, { maxResultBytes: 80 })).toEqual(projected.result);
  });

  it("enforces maxResultBytes by trimming object.items payloads", () => {
    const payload = {
      items: Array.from({ length: 20 }, (_, index) => ({
        id: index,
        label: `item-${index}`,
      })),
      page: 1,
    };
    const projected = projectResultWithMeta(payload, { maxResultBytes: 100 });
    expect(projected.truncated).toBe(true);
    const result = projected.result as unknown as {
      items: unknown[];
      page: number;
      truncated: boolean;
    };
    expect(result.items.length).toBeLessThan(20);
    expect(result.page).toBe(1);
    expect(result.truncated).toBe(true);
    expect(projected.bytes).toBeLessThanOrEqual(100);
  });

  it("enforces maxResultBytes by truncating strings and fallback objects", () => {
    const stringResult = projectResultWithMeta(
      "abcdefghijklmnopqrstuvwxyz",
      { maxResultBytes: 12 }
    );
    expect(stringResult.truncated).toBe(true);
    expect(typeof stringResult.result).toBe("string");
    expect((stringResult.result as string).length).toBeLessThan(26);
    expect(stringResult.bytes).toBeLessThanOrEqual(12);

    const objectResult = projectResultWithMeta(
      { alpha: "a".repeat(100), beta: "b".repeat(100) },
      { maxResultBytes: 40 }
    );
    expect(objectResult.truncated).toBe(true);
    expect(objectResult.bytes).toBeLessThanOrEqual(40);
    expect(objectResult.result).toMatchObject({ truncated: true });
    expect(
      serializeResultBytes((objectResult.result as { preview?: string }).preview)
    ).toBeLessThanOrEqual(40);
  });

  it("returns the projected value with exact byte count when within limits", () => {
    const value = { ok: true, list: [1, 2, 3] };
    const projected = projectResultWithMeta(value, { maxResultBytes: 1000 });
    expect(projected.result).toEqual(value);
    expect(projected.truncated).toBe(false);
    expect(projected.bytes).toBe(serializeResultBytes(projected.result));
    expect(projected.bytes).toBeLessThanOrEqual(1000);

    const full = projectResultWithMeta(value, {
      view: "full",
      maxResultBytes: 1000,
    });
    expect(full.result).toBe(value);
  });

  it("supports limits.maxResultBytes and enforceResultLimit directly", () => {
    const value = Array.from({ length: 10 }, (_, i) => `row-${i}`);
    const limited = enforceResultLimit(value, {
      limits: { maxResultBytes: 30 },
    });
    expect(limited.truncated).toBe(true);
    expect(limited.bytes).toBeLessThanOrEqual(30);
    const projected = projectResultWithMeta(value, {
      limits: { maxResultBytes: 30 },
    });
    expect(projected.truncated).toBe(true);
    expect(projected.bytes).toBeLessThanOrEqual(30);
    expect(() => enforceResultLimit(value, { maxResultBytes: 0 })).toThrow(
      ControlError
    );
  });

  it("measures UTF-8 byte sizes and applies the default protocol limit", () => {
    expect(serializeResultBytes(undefined)).toBe(0);
    expect(serializeResultBytes({ s: "é" })).toBe(
      Buffer.byteLength(JSON.stringify({ s: "é" }), "utf8")
    );
    expect(estimateResultBytes({ a: 1 })).toBe(serializeResultBytes({ a: 1 }));

    const large = "a".repeat(DEFAULT_CONTROL_LIMITS.maxResultBytes + 100);
    const projected = projectResultWithMeta(large);
    expect(projected.truncated).toBe(true);
    expect(projected.bytes).toBeLessThanOrEqual(
      DEFAULT_CONTROL_LIMITS.maxResultBytes
    );
  });
});
