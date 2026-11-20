import { expect, test, jest } from "@jest/globals";
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  BaseModel,
  Condition,
  OrderDirection,
  Repository,
  column,
  index,
  pk,
  table,
} from "@decaf-ts/core";
import { Model, model, type ModelArg } from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import type { RedisAdapter as RedisAdapterType } from "../../src/redis";

// Loaded separately for every process by bin/benchmark-redis.cjs.
const { RedisAdapter, serialize } = await import(
  process.env.REDIS_BENCH_MODULE!
);
Model.setBuilder(Model.fromModel);
jest.setTimeout(600_000);

@uses("redis")
@table("bench_deliveries")
@model()
class BenchDelivery extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;
  @column("event_id")
  @index()
  eventId!: string;
  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["status", "dueAt"])
  status!: string;
  @column()
  dueAt!: Date;
  @column()
  payload!: string;
  constructor(arg?: ModelArg<BenchDelivery>) {
    super(arg);
  }
}

test("Redis adapter benchmark", async () => {
  const size = Number(process.env.REDIS_BENCH_SIZE);
  const iterations = Number(process.env.REDIS_BENCH_ITERATIONS);
  const prefix = `{redis-bench-${randomUUID()}}`;
  const adapter = new RedisAdapter(
    { url: process.env.REDIS_URL ?? "redis://127.0.0.1:6379", prefix },
    prefix
  );
  await adapter.initialize();
  const repo = new Repository<BenchDelivery, RedisAdapterType>(adapter, BenchDelivery, true);
  const attr = Condition.attribute<BenchDelivery>;
  const now = new Date(1_700_000_000_000);
  const rows: Record<string, string> = {};
  for (let i = 0; i < size; i++) {
    const id = `d-${i}`;
    rows[id] = serialize({
      id,
      event_id: `event-${Math.floor(i / 10)}`,
      status: i % 100 === 0 ? "pending" : "completed",
      dueAt: new Date(now.getTime() + i * 1000),
      payload: "x".repeat(512),
      createdAt: now,
      updatedAt: now,
    });
  }
  const tableKey = adapter.recordKey("bench_deliveries");
  try {
    // Seed identically, outside timing. Also exercises migration of legacy hashes.
    await adapter.client.hSet(tableKey, rows);
    const equality = () =>
      repo.select().where(attr("eventId").eq("event-0")).execute();
    const coldStart = performance.now();
    expect(await equality()).toHaveLength(Math.min(10, size));
    const coldMs = performance.now() - coldStart;
    const cases: Record<
      string,
      {
        p50Ms: number;
        p95Ms: number;
        throughputPerSec: number;
        samplesMs: number[];
      }
    > = {};
    const measure = async (name: string, run: () => Promise<unknown>) => {
      for (let i = 0; i < 2; i++) await run();
      const samplesMs: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const start = performance.now();
        await run();
        samplesMs.push(performance.now() - start);
      }
      const sorted = [...samplesMs].sort((a, b) => a - b);
      cases[name] = {
        p50Ms: sorted[Math.floor(sorted.length * 0.5)],
        p95Ms:
          sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
        throughputPerSec:
          (iterations * 1000) / samplesMs.reduce((a, b) => a + b, 0),
        samplesMs,
      };
    };
    await measure("equality", equality);
    await measure("membership", () =>
      repo
        .select()
        .where(attr("eventId").in(["event-0", "event-1", "event-2"]))
        .execute()
    );
    await measure("due", () =>
      repo
        .select()
        .where(
          attr("status")
            .eq("pending")
            .and(attr("dueAt").lte(new Date(now.getTime() + size * 500)))
        )
        .orderBy("dueAt", OrderDirection.ASC)
        .limit(50)
        .execute()
    );
    await measure("primaryKey", () =>
      repo.select().where(attr("id").eq("d-0")).execute()
    );
    await measure("count", () => repo.count().execute());
    await measure("pagination", async () => {
      const page = await repo
        .select()
        .where(attr("eventId").eq("event-0"))
        .orderBy("dueAt", OrderDirection.ASC)
        .paginate(5);
      return page.page(1);
    });
    await measure("fallback", () =>
      repo.select().where(attr("payload").startsWith("x")).limit(10).execute()
    );
    const row = await repo.read("d-0");
    let flip = false;
    await measure("update", () => {
      flip = !flip;
      row.eventId = flip ? "updated-a" : "updated-b";
      return repo.update(row);
    });
    // Check the final indexed write is visible, beyond measuring latency.
    expect(
      await repo.select().where(attr("eventId").eq(row.eventId)).execute()
    ).toHaveLength(1);
    writeFileSync(
      process.env.REDIS_BENCH_OUT!,
      JSON.stringify({
        variant: process.env.REDIS_BENCH_VARIANT,
        size,
        iterations,
        coldMs,
        server: (await adapter.client.info("server"))
          .split("\n")
          .find((line: string) => line.startsWith("redis_version:"))
          ?.trim(),
        cases,
      })
    );
  } finally {
    const keys = await adapter.client.keys(`${prefix}*`);
    if (keys.length) await adapter.client.del(keys);
    await adapter.shutdown();
  }
});
