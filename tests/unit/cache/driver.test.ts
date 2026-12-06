/**
 * @module integrations/tests/unit/cache/driver
 * @summary Unit evidence for the in-memory cache driver (P2-07).
 * @description Proves the bounded/TTL-aware baseline driver: per-entry TTL
 * expiry, LRU eviction at `maxEntries`, counters, and list primitives including
 * atomic indexed append. Also pins the structural `isCacheDriver` guard.
 */
import { describe, it, expect } from "@jest/globals";
import {
  InMemoryCacheDriver,
  createInMemoryCacheDriver,
  isCacheDriver,
} from "../../../src/cache/driver";
import { CacheValidationError } from "../../../src/cache/errors";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("InMemoryCacheDriver (P2-07)", () => {
  it("rejects invalid construction options", () => {
    expect(() => new InMemoryCacheDriver({ maxEntries: 0 })).toThrow(
      CacheValidationError
    );
    expect(() => new InMemoryCacheDriver({ maxEntries: 1.5 })).toThrow(
      CacheValidationError
    );
    expect(() => new InMemoryCacheDriver({ defaultTtlMs: -1 })).toThrow(
      CacheValidationError
    );
    expect(() => new InMemoryCacheDriver({ defaultTtlMs: 1.5 })).toThrow(
      CacheValidationError
    );
  });

  it("creates through the factory and stores + reads values", async () => {
    const driver = createInMemoryCacheDriver();
    expect(driver).toBeInstanceOf(InMemoryCacheDriver);
    expect(driver.size).toBe(0);

    await driver.set("a", { n: 1 });
    expect(await driver.get("a")).toEqual({ n: 1 });
    await driver.delete("a");
    expect(await driver.get("a")).toBeUndefined();
  });

  it("expires TTL entries and sweeps them from size, while 0 disables expiry", async () => {
    const expiring = new InMemoryCacheDriver({ defaultTtlMs: 0 });
    await expiring.set("short", "v", 5);
    await expiring.set("forever", "v", 0);
    expect(expiring.size).toBe(2);

    await sleep(20);

    expect(await expiring.get("short")).toBeUndefined();
    expect(await expiring.get("forever")).toBe("v");
    expect(expiring.size).toBe(1);
  });

  it("evicts the least-recently-used entry beyond maxEntries", async () => {
    const driver = new InMemoryCacheDriver({ maxEntries: 2 });
    await driver.set("a", 1);
    await driver.set("b", 2);
    // Touch "a" so "b" becomes the LRU entry.
    expect(await driver.get("a")).toBe(1);
    await driver.set("c", 3);

    expect(driver.size).toBe(2);
    expect(driver.evictions).toBe(1);
    expect(await driver.get("a")).toBe(1);
    expect(await driver.get("b")).toBeUndefined();
    expect(await driver.get("c")).toBe(3);
  });

  it("increments counters atomically and treats non-numeric cells as zero", async () => {
    const driver = new InMemoryCacheDriver();
    expect(await driver.increment("counter")).toBe(1);
    expect(await driver.increment("counter")).toBe(2);
    expect(await driver.increment("counter")).toBe(3);
    // An existing non-numeric value resets the counter baseline to zero.
    await driver.set("other", "not-a-number");
    expect(await driver.increment("other")).toBe(1);
  });

  it("supports list push, length, and slice reads", async () => {
    const driver = new InMemoryCacheDriver();
    await driver.listPush("list", "a");
    await driver.listPush("list", "b");
    await driver.listPush("list", "c");

    expect(await driver.listLength("list")).toBe(3);
    expect(await driver.listFromTo("list", 0)).toEqual(["a", "b", "c"]);
    expect(await driver.listFromTo("list", 1, 2)).toEqual(["b"]);
    // Non-integer / negative bounds fall back to the whole list / end.
    expect(await driver.listFromTo("list", -1 as never)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(await driver.listFromTo("list", 1, -1)).toEqual(["b", "c"]);
    expect(await driver.listFromTo("list", 5)).toEqual([]);
    expect(await driver.listFromTo("list", 2, 2)).toEqual([]);
    expect(await driver.listLength("missing")).toBe(0);
  });

  it("allocates indexed list appends from a counter", async () => {
    const driver = new InMemoryCacheDriver();
    expect(await driver.listPushIndexed("events", "events:i", { kind: "a" })).toBe(0);
    expect(await driver.listPushIndexed("events", "events:i", { kind: "b" })).toBe(1);
    expect(await driver.listPushIndexed("events", "events:i", { kind: "c" })).toBe(2);

    expect(await driver.listLength("events")).toBe(3);
    expect(await driver.get("events:i")).toBe(3);
    expect(await driver.listFromTo("events", 0)).toEqual([
      { kind: "a", index: 0 },
      { kind: "b", index: 1 },
      { kind: "c", index: 2 },
    ]);
  });

  it("clears every key", async () => {
    const driver = new InMemoryCacheDriver();
    await driver.set("a", 1);
    await driver.set("b", 2);
    await driver.increment("c");
    await driver.clear();
    expect(driver.size).toBe(0);
    expect(await driver.get("a")).toBeUndefined();
    expect(await driver.increment("c")).toBe(1);
  });

  it("guards drivers structurally", () => {
    expect(isCacheDriver(new InMemoryCacheDriver())).toBe(true);
    expect(
      isCacheDriver({
        get() {},
        set() {},
        delete() {},
        clear() {},
      })
    ).toBe(true);
    expect(isCacheDriver(null)).toBe(false);
    expect(isCacheDriver({})).toBe(false);
    expect(isCacheDriver({ get() {}, set() {} })).toBe(false);
  });
});
