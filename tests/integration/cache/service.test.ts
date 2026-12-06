/**
 * @module integrations/tests/integration/cache/service
 * @summary Integration evidence that CacheService delegates its full contract
 * to an injected CacheDriver (P2-07).
 * @description Uses a small in-memory fake driver that records every call. The
 * test proves the service is a pure orchestration layer: it resolves TTLs and
 * scoped keys, clones values, and forwards every operation (get/set/delete/
 * clear/increment/listLength/listPush/listFromTo/listPushIndexed) to the bound
 * driver without re-implementing storage.
 */
import { describe, it, expect } from "@jest/globals";
import { CacheService } from "../../../src/cache/service";
import type { CacheDriver } from "../../../src/cache/types";

interface RecordedCall {
  op: string;
  args: unknown[];
}

class RecordingCacheDriver implements CacheDriver {
  readonly calls: RecordedCall[] = [];
  private readonly values = new Map<string, unknown>();
  private readonly lists = new Map<string, unknown[]>();
  private readonly counters = new Map<string, number>();

  private record(op: string, ...args: unknown[]): void {
    this.calls.push({ op, args });
  }

  ops(): string[] {
    return this.calls.map((call) => call.op);
  }

  async get(key: string): Promise<unknown> {
    this.record("get", key);
    return this.values.get(key);
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    this.record("set", key, value, ttlMs);
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.record("delete", key);
    this.values.delete(key);
  }

  async clear(): Promise<void> {
    this.record("clear");
    this.values.clear();
    this.lists.clear();
    this.counters.clear();
  }

  async increment(key: string): Promise<number> {
    this.record("increment", key);
    const next = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, next);
    return next;
  }

  async listLength(key: string): Promise<number> {
    this.record("listLength", key);
    return (this.lists.get(key) ?? []).length;
  }

  async listPush(key: string, value: unknown): Promise<void> {
    this.record("listPush", key, value);
    const list = this.lists.get(key) ?? [];
    list.push(value);
    this.lists.set(key, list);
  }

  async listFromTo(key: string, from: number, to?: number): Promise<unknown[]> {
    this.record("listFromTo", key, from, to);
    const list = this.lists.get(key) ?? [];
    return list.slice(from, to ?? list.length);
  }

  async listPushIndexed(
    listKey: string,
    counterKey: string,
    value: Record<string, unknown>,
    ttlMs?: number
  ): Promise<number> {
    this.record("listPushIndexed", listKey, counterKey, value, ttlMs);
    const index = this.counters.get(counterKey) ?? 0;
    this.counters.set(counterKey, index + 1);
    const list = this.lists.get(listKey) ?? [];
    list.push({ ...value, index });
    this.lists.set(listKey, list);
    return index;
  }
}

function makeService(driver: RecordingCacheDriver): CacheService {
  return new CacheService({
    driver,
    config: { namespace: "app", defaultTtlMs: 9000 },
    scope: { owner: "alice" },
  });
}

describe("CacheService delegates the full contract to an injected driver (P2-07)", () => {
  it("forwards get/set/delete/clear with scoped keys and resolved TTLs", async () => {
    const driver = new RecordingCacheDriver();
    const service = makeService(driver);
    const value = { nested: { n: 1 } };

    await service.set("profile", value, { ttlMs: 1234 });
    // The value handed to the driver is a clone, not the caller's reference.
    const setCall = driver.calls.find((call) => call.op === "set")!;
    expect(setCall.args[0]).toBe("cache:app:alice:profile");
    expect(setCall.args[2]).toBe(1234);
    expect(setCall.args[1]).toEqual(value);
    expect(setCall.args[1]).not.toBe(value);

    expect(await service.get("profile")).toEqual(value);
    expect(await service.has("profile")).toBe(true);
    expect(await service.has("absent")).toBe(false);

    await service.delete("profile");
    await service.clear();

    expect(driver.ops()).toEqual([
      "set",
      "get",
      "get",
      "get",
      "delete",
      "clear",
    ]);
    expect(driver.calls[5].args).toEqual([]);
  });

  it("uses the configured default TTL when no per-entry TTL is given", async () => {
    const driver = new RecordingCacheDriver();
    const service = makeService(driver);
    await service.set("k", 1);
    const setCall = driver.calls.find((call) => call.op === "set")!;
    expect(setCall.args[2]).toBe(9000);
  });

  it("forwards counter and list operations with fully-qualified keys", async () => {
    const driver = new RecordingCacheDriver();
    const service = makeService(driver);

    expect(await service.increment("counter")).toBe(1);
    expect(await service.increment("counter")).toBe(2);

    await service.listPush("stack", { n: 1 });
    await service.listPush("stack", { n: 2 });
    expect(await service.listLength("stack")).toBe(2);
    expect(await service.listRange("stack", 0, 1)).toEqual([{ n: 1 }]);

    const index = await service.listPushIndexed(
      "events",
      "events:i",
      { kind: "click" },
      500
    );
    expect(index).toBe(0);

    expect(driver.calls[0]).toEqual({
      op: "increment",
      args: ["cache:app:alice:counter"],
    });
    expect(driver.calls[2]).toEqual({
      op: "listPush",
      args: ["cache:app:alice:stack", { n: 1 }],
    });
    expect(driver.calls[4]).toEqual({
      op: "listLength",
      args: ["cache:app:alice:stack"],
    });
    expect(driver.calls[5]).toEqual({
      op: "listFromTo",
      args: ["cache:app:alice:stack", 0, 1],
    });
    expect(driver.calls[6]).toEqual({
      op: "listPushIndexed",
      args: [
        "cache:app:alice:events",
        "cache:app:alice:events%3Ai",
        { kind: "click" },
        500,
      ],
    });
  });

  it("clones values from the driver on listRange and rejects a non-array result", async () => {
    const driver = new RecordingCacheDriver();
    const service = makeService(driver);
    await service.listPush("stack", { n: 1 });

    const sliced = (await service.listRange("stack")) as Array<{ n: number }>;
    sliced[0].n = 99;
    expect(await service.listRange("stack")).toEqual([{ n: 1 }]);

    const badDriver = new RecordingCacheDriver();
    badDriver.listFromTo = async () => ({ not: "a list" }) as never;
    const badService = new CacheService({ driver: badDriver });
    await expect(badService.listRange("stack")).rejects.toThrow(
      /did not resolve to an array/
    );
  });
});
