import { describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { resolveRedisUrl } from "../helpers/redis";
import { runRedisNativeBenchmark } from "../benchmark/redis-native.harness";

jest.setTimeout(60_000);

describe("Native Redis versus Decaf benchmark correctness", () => {
  it("checks full records, Dates, mapped columns, order, counts and pages in every path, then cleans up", async () => {
    const url = await resolveRedisUrl();
    const prefix = `{redis-native-test-${randomUUID()}}`;
    const verify = createClient({ url });
    await verify.connect();
    try {
      const result = await runRedisNativeBenchmark({
        url,
        prefix,
        size: 300,
        matches: 7,
        payloadBytes: 128,
        warmup: 1,
        iterations: 2,
      });
      expect(result.verifiedOperations).toEqual([
        "read",
        "count",
        "equality",
        "membership",
        "due",
        "pagination",
      ]);
      expect(result.timings).toHaveLength(18);
      expect(new Set(result.timings.map((timing) => timing.variant))).toEqual(
        new Set(["native", "adapter", "repository"])
      );
      expect(await verify.keys(`${prefix}:*`)).toEqual([]);
    } finally {
      await verify.quit();
    }
  });
});
