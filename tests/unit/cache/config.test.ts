/**
 * @module integrations/tests/unit/cache/config
 * @summary Unit evidence for the reusable cache config, scoping, and JSON-safety
 * helpers (P2-07).
 * @description Proves the fail-closed normalization contract: default
 * provider/TTL/max-entry values, rejection of invalid provider/TTL/key/scope,
 * prototype-pollution safe key composition, and the JSON-safety guard that
 * rejects functions, class instances, cycles, and non-finite numbers.
 */
import { describe, it, expect } from "@jest/globals";
import {
  assertCacheKey,
  cloneCacheJsonValue,
  composeCacheKey,
  isCacheJsonSafe,
  normalizeCacheConfig,
  normalizeCacheProvider,
  normalizeCacheScope,
  normalizeTtlMs,
} from "../../../src/cache/config";
import {
  CacheSerializationError,
  CacheValidationError,
} from "../../../src/cache/errors";
import {
  CACHE_DEFAULT_MAX_ENTRIES,
  CACHE_DEFAULT_TTL_MS,
  CACHE_MAX_KEY_LENGTH,
  CACHE_MAX_TTL_MS,
} from "../../../src/cache/types";

class NotPlain {
  value = 1;
}

describe("cache config normalization (P2-07)", () => {
  it("applies provider, TTL, and max-entry defaults", () => {
    const resolved = normalizeCacheConfig();
    expect(resolved).toMatchObject({
      id: undefined,
      name: "cache",
      provider: "memory",
      namespace: undefined,
      defaultTtlMs: CACHE_DEFAULT_TTL_MS,
      maxEntries: CACHE_DEFAULT_MAX_ENTRIES,
    });
  });

  it("defaults an empty provider/anonymous config to memory but keeps explicit values", () => {
    expect(normalizeCacheProvider(undefined)).toBe("memory");
    expect(normalizeCacheProvider(null)).toBe("memory");
    expect(normalizeCacheProvider("")).toBe("memory");
    expect(normalizeCacheProvider("mastra")).toBe("mastra");

    const resolved = normalizeCacheConfig({
      id: "  profile-1  ",
      name: "  primary  ",
      provider: "mastra",
      namespace: "  app  ",
      defaultTtlMs: 0,
      maxEntries: 5,
    });
    expect(resolved).toEqual({
      id: "profile-1",
      name: "primary",
      provider: "mastra",
      namespace: "app",
      defaultTtlMs: 0,
      maxEntries: 5,
    });
  });

  it("fails closed on an invalid provider", () => {
    for (const provider of ["redis", "Mastra", " memory ", 0, false, {}]) {
      expect(() => normalizeCacheProvider(provider)).toThrow(
        CacheValidationError
      );
    }
    expect(() => normalizeCacheProvider("redis")).toThrow(/Invalid cache provider/);
  });

  it("fails closed on an invalid cache name and max-entry value", () => {
    expect(() => normalizeCacheConfig({ name: "x".repeat(201) })).toThrow(
      CacheValidationError
    );
    for (const maxEntries of [0, -1, 1.5, "abc", {}, null]) {
      expect(() => normalizeCacheConfig({ maxEntries } as never)).toThrow(
        CacheValidationError
      );
    }
    // Numeric strings are accepted because positiveIntegerOf coerces them.
    expect(normalizeCacheConfig({ maxEntries: "7" as never }).maxEntries).toBe(7);
  });

  it("resolves TTLs and rejects negative, fractional, infinite, and over-long values", () => {
    expect(normalizeTtlMs(undefined, 1234)).toBe(1234);
    expect(normalizeTtlMs(null, 1234)).toBe(1234);
    expect(normalizeTtlMs(0)).toBe(0);
    expect(normalizeTtlMs("2500" as never)).toBe(2500);
    expect(normalizeTtlMs(CACHE_MAX_TTL_MS)).toBe(CACHE_MAX_TTL_MS);

    for (const ttl of [-1, 1.5, Infinity, NaN, true, {}, CACHE_MAX_TTL_MS + 1]) {
      expect(() => normalizeTtlMs(ttl as never)).toThrow(CacheValidationError);
    }
  });

  it("validates keys and rejects prototype-polluting segments", () => {
    expect(assertCacheKey("user:profile")).toBe("user:profile");
    for (const key of ["", "   ", 5, null, undefined]) {
      expect(() => assertCacheKey(key as never)).toThrow(CacheValidationError);
    }
    expect(() => assertCacheKey("x".repeat(CACHE_MAX_KEY_LENGTH + 1))).toThrow(
      CacheValidationError
    );
    for (const key of [
      "__proto__",
      "a:__proto__:b",
      "constructor",
      "user.constructor",
      "x/prototype/y",
      "a: constructor :b",
    ]) {
      expect(() => assertCacheKey(key)).toThrow(CacheValidationError);
    }
  });

  it("composes scoped keys with collision-safe encoding", () => {
    expect(composeCacheKey("plain")).toBe("plain");
    expect(composeCacheKey("plain", { owner: "alice" })).toBe("cache:_:alice:plain");
    expect(composeCacheKey("plain", null, "app")).toBe("cache:app:_:plain");
    expect(composeCacheKey("plain", { owner: "alice", namespace: "app" })).toBe(
      "cache:app:alice:plain"
    );
    // Scope namespace overrides the service-level namespace.
    expect(composeCacheKey("plain", { namespace: "scoped" }, "app")).toBe(
      "cache:scoped:_:plain"
    );
    // Segment values are URL-encoded so '/' and ':' cannot collide.
    expect(composeCacheKey("a/b:c", { owner: "o/w", namespace: "n s" })).toBe(
      "cache:n%20s:o%2Fw:a%2Fb%3Ac"
    );
    // Key validation still runs before composition.
    expect(() => composeCacheKey("__proto__", { owner: "alice" })).toThrow(
      CacheValidationError
    );
  });

  it("normalizes scopes and rejects non-string owner/namespace values", () => {
    expect(normalizeCacheScope()).toBeUndefined();
    expect(normalizeCacheScope(null)).toBeUndefined();
    expect(normalizeCacheScope({})).toEqual({ owner: null, namespace: null });
    expect(normalizeCacheScope({ owner: "a", namespace: "b" })).toEqual({
      owner: "a",
      namespace: "b",
    });
    expect(() => normalizeCacheScope({ owner: 1 as never })).toThrow(
      CacheValidationError
    );
    expect(() => normalizeCacheScope({ namespace: {} as never })).toThrow(
      CacheValidationError
    );
  });

  it("clones JSON-safe values into isolated plain structures", () => {
    const source = { nested: { list: [1, "two", null, true] } };
    const clone = cloneCacheJsonValue(source);
    expect(clone).toEqual(source);
    expect(clone).not.toBe(source);
    expect((clone as typeof source).nested).not.toBe(source.nested);

    const withUndefined = { keep: 1, drop: undefined };
    expect(cloneCacheJsonValue(withUndefined as never)).toEqual({ keep: 1 });
  });

  it("rejects non-JSON-safe values with CacheSerializationError", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    const cases: Array<[string, unknown]> = [
      ["function", () => 1],
      ["symbol", Symbol("x")],
      ["bigint", 10n],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["undefined", undefined],
      ["class instance", new NotPlain()],
      ["Date", new Date()],
      ["cycle", cyclic],
      ["nested function", { run: () => 1 }],
      ["array undefined", [undefined]],
    ];

    for (const [label, value] of cases) {
      expect(() => cloneCacheJsonValue(value)).toThrow(CacheSerializationError);
      expect(isCacheJsonSafe(value)).toBe(false);
      // sanity: the label is only for the failure message above
      expect(label.length).toBeGreaterThan(0);
    }

    expect(isCacheJsonSafe({ ok: [1, 2, { a: "b" }] })).toBe(true);
    expect(isCacheJsonSafe(null)).toBe(true);
  });
});
