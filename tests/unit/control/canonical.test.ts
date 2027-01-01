import { describe, it, expect } from "@jest/globals";
import { canonicalJson, ControlError } from "../../../src/control";

describe("canonicalJson", () => {
  it("serializes primitives deterministically", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(false)).toBe("false");
    expect(canonicalJson(12)).toBe("12");
    expect(canonicalJson("a\"b")).toBe('"a\\"b"');
    expect(canonicalJson(Number.NaN)).toBe("null");
    expect(canonicalJson(Number.POSITIVE_INFINITY)).toBe("null");
    expect(canonicalJson(10n)).toBe('"10"');
    expect(canonicalJson(undefined)).toBe("null");
  });

  it("sorts object keys, keeps array order, and drops undefined values", () => {
    const left = {
      b: 1,
      a: { z: [3, 2, 1], y: "x" },
      skipped: undefined,
    };
    const right = {
      a: { y: "x", z: [3, 2, 1] },
      b: 1,
    };
    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(canonicalJson(left)).toBe(
      '{"a":{"y":"x","z":[3,2,1]},"b":1}'
    );
    expect(canonicalJson([3, 2, 1])).not.toBe(canonicalJson([1, 2, 3]));
  });

  it("throws a ControlError VALIDATION on circular references", () => {
    const value: Record<string, unknown> = { a: 1 };
    value.self = value;
    let thrown: unknown;
    try {
      canonicalJson(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");
  });
});
