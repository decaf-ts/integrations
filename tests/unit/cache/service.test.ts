/**
 * @module integrations/tests/unit/cache/service
 * @summary Unit evidence for the provider-agnostic CacheService over the
 * in-memory baseline (P2-07).
 * @description Proves JSON clone isolation on read/write, delete/clear/has,
 * getOrSet memoization, hit/miss/eviction accounting, owner/namespace scoping,
 * fail-closed rejection of non-JSON-safe values, and fail-closed behavior for
 * an unbound production provider.
 */
import { describe, it, expect } from "@jest/globals";
import { CacheService } from "../../../src/cache/service";
import {
  CacheBindingError,
  CacheSerializationError,
  CacheValidationError,
} from "../../../src/cache/errors";
import type { CacheDriver } from "../../../src/cache/types";

class Point {
  constructor(readonly x: number, readonly y: number) {}
}

describe("CacheService over InMemoryCacheDriver (P2-07)", () => {
  it("boots the memory provider with resolved defaults", () => {
    const service = new CacheService();
    expect(service.provider).toBe("memory");
    expect(service.hasDriver).toBe(true);
    expect(service.config).toMatchObject({
      name: "cache",
      provider: "memory",
      defaultTtlMs: 300_000,
      maxEntries: 1000,
    });
    // The exposed config is a defensive copy.
    const snapshot = service.config;
    snapshot.provider = "mastra";
    expect(service.provider).toBe("memory");
  });

  it("clones values on write and on read so callers cannot mutate stored state", async () => {
    const service = new CacheService();
    const source = { nested: { list: [1, 2, 3] } };
    await service.set("obj", source);

    source.nested.list.push(99);
    expect(await service.get("obj")).toEqual({ nested: { list: [1, 2, 3] } });

    const read = (await service.get("obj")) as typeof source;
    read.nested.list.push(42);
    expect(await service.get("obj")).toEqual({ nested: { list: [1, 2, 3] } });
  });

  it("delete/clear/has reflect stored keys and count misses", async () => {
    const service = new CacheService();
    await service.set("a", 1);
    expect(await service.has("a")).toBe(true);
    expect(await service.has("missing")).toBe(false);
    await service.delete("a");
    expect(await service.has("a")).toBe(false);

    await service.set("b", 2);
    await service.set("c", 3);
    await service.clear();
    expect(await service.has("b")).toBe(false);
    expect(service.stats().size).toBe(0);
  });

  it("getOrSet memoizes the factory result and skips the factory on a hit", async () => {
    const service = new CacheService();
    let calls = 0;
    const factory = async () => {
      calls += 1;
      return { computed: calls };
    };

    expect(await service.getOrSet("k", factory)).toEqual({ computed: 1 });
    expect(await service.getOrSet("k", factory)).toEqual({ computed: 1 });
    expect(calls).toBe(1);
    // One miss from the first get + one hit from the second.
    const stats = service.stats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
  });

  it("counts hits, misses, evictions, and reports live size", async () => {
    const service = new CacheService({ config: { maxEntries: 2 } });
    await service.set("a", 1);
    await service.set("b", 2);
    expect(await service.get("a")).toBe(1); // hit
    expect(await service.get("nope")).toBeUndefined(); // miss
    await service.set("c", 3); // evicts b

    const stats = service.stats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
    expect(stats.evictions).toBe(1);
    expect(stats.size).toBe(2);
  });

  it("scopes keys by default owner/namespace and isolates reads", async () => {
    const service = new CacheService({
      config: { namespace: "app" },
      scope: { owner: "alice" },
    });
    expect(service.scopedKey("profile")).toBe("cache:app:alice:profile");

    await service.set("profile", { name: "Alice" });
    expect(await service.get("profile")).toEqual({ name: "Alice" });
    // A different owner addresses a different key in the same driver.
    expect(await service.get("profile", { owner: "bob" })).toBeUndefined();
    // An explicit namespace overrides the configured one for that call.
    expect(service.scopedKey("profile", { namespace: "tenant" })).toBe(
      "cache:tenant:alice:profile"
    );
  });

  it("increments and supports list primitives through the service", async () => {
    const service = new CacheService();
    expect(await service.increment("counter")).toBe(1);
    expect(await service.increment("counter")).toBe(2);

    await service.listPush("stack", { n: 1 });
    await service.listPush("stack", { n: 2 });
    expect(await service.listLength("stack")).toBe(2);
    expect(await service.listRange("stack", 0)).toEqual([{ n: 1 }, { n: 2 }]);

    const index = await service.listPushIndexed("events", "events:i", {
      kind: "click",
    });
    expect(index).toBe(0);
    expect(await service.listRange("events", 0)).toEqual([
      { kind: "click", index: 0 },
    ]);
  });

  it("fails closed on non-JSON-safe write values", async () => {
    const service = new CacheService();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    await expect(service.set("fn", () => 1)).rejects.toBeInstanceOf(
      CacheSerializationError
    );
    await expect(service.set("cls", new Point(1, 2))).rejects.toBeInstanceOf(
      CacheSerializationError
    );
    await expect(service.set("cycle", cyclic)).rejects.toBeInstanceOf(
      CacheSerializationError
    );
    await expect(service.set("nan", Number.NaN)).rejects.toBeInstanceOf(
      CacheSerializationError
    );
    await expect(service.listPush("list", () => 1)).rejects.toBeInstanceOf(
      CacheSerializationError
    );
    // Nothing reached the driver.
    expect(await service.has("fn")).toBe(false);
  });

  it("fails closed when listPushIndexed receives a non-object value", async () => {
    const service = new CacheService();
    await expect(
      service.listPushIndexed("list", "counter", [1, 2] as never)
    ).rejects.toBeInstanceOf(CacheValidationError);
    await expect(
      service.listPushIndexed("list", "counter", "nope" as never)
    ).rejects.toBeInstanceOf(CacheValidationError);
  });

  it("fails closed on a read of a non-JSON-safe driver value", async () => {
    const driver: CacheDriver = {
      get: async () => new Point(1, 2),
      set: async () => undefined,
      delete: async () => undefined,
      clear: async () => undefined,
      increment: async () => 1,
      listLength: async () => 0,
      listPush: async () => undefined,
      listFromTo: async () => [],
    };
    const service = new CacheService({ driver });
    await expect(service.get("obj")).rejects.toBeInstanceOf(
      CacheSerializationError
    );
  });

  it("rejects an injected object that is not a CacheDriver", () => {
    expect(
      () => new CacheService({ driver: { get: () => undefined } as never })
    ).toThrow(CacheBindingError);
  });

  it("fails closed on an unbound mastra provider for every operation", async () => {
    const service = new CacheService({ config: { provider: "mastra" } });
    expect(service.provider).toBe("mastra");
    expect(service.hasDriver).toBe(false);
    expect(service.stats()).toEqual({
      hits: 0,
      misses: 0,
      evictions: 0,
      size: undefined,
    });

    const operations: Array<() => Promise<unknown>> = [
      () => service.get("k"),
      () => service.set("k", 1),
      () => service.delete("k"),
      () => service.clear(),
      () => service.has("k"),
      () => service.getOrSet("k", () => 1),
      () => service.increment("k"),
      () => service.listLength("k"),
      () => service.listPush("k", 1),
      () => service.listRange("k"),
      () => service.listPushIndexed("k", "k:i", { a: 1 }),
    ];

    for (const operation of operations) {
      await expect(operation()).rejects.toBeInstanceOf(CacheBindingError);
      await expect(operation()).rejects.toMatchObject({ code: 503 });
    }
  });
});
