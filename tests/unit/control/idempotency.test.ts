import { describe, it, expect, jest } from "@jest/globals";
import {
  ControlError,
  MemoryIdempotencyStore,
  assertValidIdempotencyKey,
  computeIdempotencyKey,
  controlError,
  createIdempotencyKey,
  executeIdempotent,
  fingerprintIdempotencyRequest,
  isValidIdempotencyKey,
} from "../../../src/control";
import type { ControlIdempotencyStore } from "../../../src/control";

describe("control idempotency", () => {
  it("validates idempotency keys", () => {
    expect(isValidIdempotencyKey("key-1")).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(256))).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(257))).toBe(false);
    expect(isValidIdempotencyKey("")).toBe(false);
    expect(isValidIdempotencyKey("has space")).toBe(false);
    expect(isValidIdempotencyKey("tab\there")).toBe(false);
    expect(isValidIdempotencyKey(123)).toBe(false);
    expect(isValidIdempotencyKey(null)).toBe(false);

    expect(() => assertValidIdempotencyKey("valid")).not.toThrow();
    let thrown: unknown;
    try {
      assertValidIdempotencyKey("bad key");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");
  });

  it("computes deterministic idempotency keys from request content", () => {
    const request = {
      session: "s1",
      surface: "items",
      op: "create",
      target: "t1",
      args: { a: 1, b: { c: 2, d: 3 } },
    };
    const key = computeIdempotencyKey(request);
    expect(key).toMatch(/^idem_[0-9a-f]{32}$/);
    expect(createIdempotencyKey(request)).toBe(key);
    expect(
      computeIdempotencyKey({
        ...request,
        args: { b: { d: 3, c: 2 }, a: 1 },
      })
    ).toBe(key);
    expect(computeIdempotencyKey({ ...request, session: "s2" })).not.toBe(key);
    expect(computeIdempotencyKey({ ...request, surface: "other" })).not.toBe(key);
    expect(computeIdempotencyKey({ ...request, op: "update" })).not.toBe(key);
    expect(computeIdempotencyKey({ ...request, target: "t2" })).not.toBe(key);
    expect(
      computeIdempotencyKey({ ...request, args: { a: 2, b: { c: 2, d: 3 } } })
    ).not.toBe(key);

    expect(() =>
      computeIdempotencyKey(null as unknown as Parameters<typeof computeIdempotencyKey>[0])
    ).toThrow(ControlError);
    expect(() =>
      computeIdempotencyKey({ surface: "", op: "create" })
    ).toThrow(ControlError);
    expect(() =>
      computeIdempotencyKey({ surface: "items", op: " " })
    ).toThrow(ControlError);
  });

  it("fingerprints requests deterministically", () => {
    const left = fingerprintIdempotencyRequest({ surface: "items", op: "x", args: { a: 1, b: 2 } });
    const right = fingerprintIdempotencyRequest({ args: { b: 2, a: 1 }, op: "x", surface: "items" });
    expect(left).toBe(right);
    expect(left).toMatch(/^[0-9a-f]{64}$/);
    expect(
      fingerprintIdempotencyRequest({ surface: "items", op: "x", args: { a: 2 } })
    ).not.toBe(left);
  });

  it("supports the in-memory idempotency store", () => {
    const store = new MemoryIdempotencyStore();
    expect(store.size).toBe(0);
    expect(store.get("missing")).toBeUndefined();
    const record = {
      key: "k1",
      fingerprint: "fp",
      status: "completed" as const,
      createdAt: 1,
      completedAt: 2,
      result: { ok: true },
    };
    store.set("k1", record);
    expect(store.size).toBe(1);
    expect(store.get("k1")).toEqual(record);
    store.delete("k1");
    expect(store.get("k1")).toBeUndefined();
    store.set("k2", record);
    store.clear();
    expect(store.size).toBe(0);
  });

  it("executes once and replays the completed result", async () => {
    const store = new MemoryIdempotencyStore();
    const execute = jest.fn(async () => ({ value: 42 }));
    const times = [1000, 2000];
    const now = jest.fn(() => times.shift() ?? 3000);
    const request = { surface: "items", op: "create", args: { name: "a" } };

    const first = await executeIdempotent({
      key: "op-1",
      store,
      request,
      execute,
      now,
    });
    expect(first.replayed).toBe(false);
    expect(first.result).toEqual({ value: 42 });
    expect(first.record).toMatchObject({
      key: "op-1",
      status: "completed",
      createdAt: 1000,
      completedAt: 2000,
      result: { value: 42 },
    });
    expect(first.record.fingerprint).toBe(fingerprintIdempotencyRequest(request));

    const second = await executeIdempotent({
      key: "op-1",
      store,
      request,
      execute,
      now,
    });
    expect(second.replayed).toBe(true);
    expect(second.result).toEqual({ value: 42 });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects reuse of a key for a different request with CONFLICT", async () => {
    const store = new MemoryIdempotencyStore();
    const execute = jest.fn(async () => "ok");
    await executeIdempotent({
      key: "op-2",
      store,
      request: { surface: "items", op: "create", args: { name: "a" } },
      execute,
    });
    let thrown: unknown;
    try {
      await executeIdempotent({
        key: "op-2",
        store,
        request: { surface: "items", op: "create", args: { name: "b" } },
        execute,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("CONFLICT");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects an in-progress key with CONFLICT", async () => {
    const store = new MemoryIdempotencyStore();
    store.set("pending-key", {
      key: "pending-key",
      fingerprint: "",
      status: "pending",
      createdAt: 1,
    });
    const execute = jest.fn(async () => "never");
    let thrown: unknown;
    try {
      await executeIdempotent({ key: "pending-key", store, execute });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("CONFLICT");
    expect((thrown as ControlError).message).toContain("in progress");
    expect(execute).not.toHaveBeenCalled();
  });

  it("records failed executions and allows retry with the same key", async () => {
    const store = new MemoryIdempotencyStore();
    const request = { surface: "items", op: "create", args: { name: "a" } };
    const times = [10, 20, 30, 40];
    const now = () => times.shift() ?? 50;

    let thrown: unknown;
    try {
      await executeIdempotent({
        key: "retry-key",
        store,
        request,
        now,
        execute: async () => {
          throw controlError("NOT_FOUND", "missing item");
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("NOT_FOUND");
    const failed = store.get("retry-key");
    expect(failed).toMatchObject({
      status: "failed",
      createdAt: 10,
      completedAt: 20,
      error: { code: "NOT_FOUND" },
    });
    expect(failed?.error?.message).toContain("missing item");

    const retry = await executeIdempotent({
      key: "retry-key",
      store,
      request,
      now,
      execute: async () => ({ retried: true }),
    });
    expect(retry.replayed).toBe(false);
    expect(retry.result).toEqual({ retried: true });
    expect(retry.record).toMatchObject({
      status: "completed",
      createdAt: 30,
      completedAt: 40,
      result: { retried: true },
    });
  });

  it("wraps non-control execution failures as INTERNAL and records the error", async () => {
    const store = new MemoryIdempotencyStore();
    let thrown: unknown;
    try {
      await executeIdempotent({
        key: "raw-failure",
        store,
        request: { surface: "items", op: "create", args: { name: "a" } },
        execute: async () => {
          throw new Error("boom");
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("INTERNAL");
    expect(store.get("raw-failure")).toMatchObject({
      status: "failed",
      error: { code: "INTERNAL" },
    });
  });

  it("validates key, store and execute arguments", async () => {
    const store = new MemoryIdempotencyStore();
    const execute = jest.fn(async () => "ok");
    await expect(
      executeIdempotent({ key: "bad key", store, execute })
    ).rejects.toBeInstanceOf(ControlError);
    await expect(
      executeIdempotent({
        key: "ok",
        store: null as unknown as ControlIdempotencyStore,
        execute,
      })
    ).rejects.toBeInstanceOf(ControlError);
    await expect(
      executeIdempotent({
        key: "ok",
        store: { get: () => undefined } as unknown as ControlIdempotencyStore,
        execute,
      })
    ).rejects.toBeInstanceOf(ControlError);
    await expect(
      executeIdempotent({
        key: "ok",
        store,
        execute: "not-a-function" as unknown as () => Promise<unknown>,
      })
    ).rejects.toBeInstanceOf(ControlError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("supports an explicit fingerprint override", async () => {
    const store = new MemoryIdempotencyStore();
    const execute = jest.fn(async () => "ok");
    await executeIdempotent({
      key: "fp-key",
      store,
      fingerprint: "custom-fp",
      execute,
    });
    expect(store.get("fp-key")?.fingerprint).toBe("custom-fp");
    let thrown: unknown;
    try {
      await executeIdempotent({
        key: "fp-key",
        store,
        fingerprint: "different-fp",
        execute,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("CONFLICT");
  });
});
