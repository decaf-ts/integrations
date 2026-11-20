import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import {
  BaseModel,
  Condition,
  Context,
  OrderDirection,
  Repository,
  column,
  index,
  pk,
  table,
} from "@decaf-ts/core";
import {
  ConflictError,
  NotFoundError,
  OperationKeys,
} from "@decaf-ts/db-decorators";
import { Model, model, type ModelArg } from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import { Logging } from "@decaf-ts/logging";
import { RedisAdapter, RedisFlavour, serialize } from "../../src/redis";
import {
  cleanupRedisTestResources,
  setupRedisAdapter,
  type RedisTestResources,
} from "../helpers/redis";

Model.setBuilder(Model.fromModel);
jest.setTimeout(60000);

@uses(RedisFlavour)
@table("indexed_deliveries")
@model()
class IndexedDelivery extends BaseModel {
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
  @index()
  score!: number;

  @column()
  @index()
  active?: boolean;

  @column()
  @index()
  big?: bigint;

  @column()
  note?: string;

  constructor(arg?: ModelArg<IndexedDelivery>) {
    super(arg);
  }
}

describe("Redis secondary indexes", () => {
  let resources: RedisTestResources;
  let adapter: RedisAdapter;
  let scanAdapter: RedisAdapter;
  let repo: Repository<IndexedDelivery, RedisAdapter>;
  let scan: Repository<IndexedDelivery, RedisAdapter>;
  const attr = Condition.attribute<IndexedDelivery>;
  const ids = (rows: IndexedDelivery[]) => rows.map((row) => row.id).sort();
  const query = (r: typeof repo, condition: Condition<IndexedDelivery>) =>
    r.select().where(condition).execute();

  beforeAll(async () => {
    resources = await setupRedisAdapter("indexes");
    adapter = resources.adapter;
    scanAdapter = new RedisAdapter(
      {
        url: resources.url,
        prefix: resources.prefix,
        useSecondaryIndexes: false,
      },
      `${adapter.alias}-scan`
    );
    await scanAdapter.initialize();
    repo = new Repository(adapter, IndexedDelivery, true);
    scan = new Repository(scanAdapter, IndexedDelivery, true);
    // Existing hashes predate secondary indexes. The first indexed query must
    // backfill them without changing the stored records or column names.
    const rows: Record<string, string> = {};
    for (let i = 0; i < 300; i++) {
      const id = `d-${i}`;
      rows[id] = serialize({
        id,
        event_id: `event-${i % 30}`,
        status: i % 2 ? "pending" : "completed",
        dueAt: new Date(1_700_000_000_000 + i * 1000),
        score: i,
        active: i % 3 === 0 ? undefined : i % 3 === 1,
        big: BigInt(i) + 12345678901234567890n,
        note: i % 2 ? "hello" : "world",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    await adapter.client.hSet(adapter.recordKey("indexed_deliveries"), rows);
  });

  afterAll(async () => {
    await scanAdapter?.shutdown();
    await cleanupRedisTestResources(resources);
  });

  it("backfills existing data and only rebuilds matching models", async () => {
    const revert = jest.spyOn(adapter, "revert");
    const fullScan = jest.spyOn(adapter.client, "hGetAll");
    try {
      expect(ids(await query(repo, attr("eventId").eq("event-7")))).toEqual(
        ids(await query(scan, attr("eventId").eq("event-7")))
      );
      // The core Statement also reverts each returned row once.
      expect(revert).toHaveBeenCalledTimes(20);
      expect(fullScan).not.toHaveBeenCalled();
    } finally {
      revert.mockRestore();
      fullScan.mockRestore();
    }
  });

  it("matches scan semantics for equality, membership, ranges, AND/OR and fallbacks", async () => {
    const conditions = [
      attr("eventId").eq("event-1"),
      attr("eventId").eq("missing"),
      attr("eventId").in(["event-1", "event-3", "event-1"]),
      attr("eventId").in([]),
      attr("id").eq("d-7"),
      attr("id").in(["d-7", "d-8", "missing"]),
      attr("score").gt(280),
      attr("score").gte(280),
      attr("score").lt(10),
      attr("score").lte(10),
      attr("score").between(33, 50),
      attr("dueAt").lte(new Date(1_700_000_010_000)),
      attr("active").eq(true),
      attr("active").eq(false),
      attr("active").eq(undefined),
      attr("big").eq(12345678901234567897n),
      attr("score").gt(30).and(attr("status").eq("pending")),
      attr("eventId").eq("event-7").or(attr("score").gte(295)),
      attr("eventId").eq("event-7").and(attr("note").startsWith("he")),
      attr("eventId").eq("event-7").or(attr("note").eq("world")),
      attr("note").startsWith("he"),
      attr("active").exists(false),
    ];
    for (const condition of conditions)
      expect(ids(await query(repo, condition))).toEqual(
        ids(await query(scan, condition))
      );
  });

  it("keeps indexed results correct across writes, independent clients, and deletes", async () => {
    const created = await scan.create(
      new IndexedDelivery({
        id: "new",
        eventId: "new-event",
        status: "pending",
        dueAt: new Date(),
        score: 1000,
      })
    );
    expect(ids(await query(repo, attr("eventId").eq("new-event")))).toEqual([
      "new",
    ]);
    created.eventId = "moved-event";
    created.score = 2000;
    await scan.update(created);
    expect(await query(repo, attr("eventId").eq("new-event"))).toEqual([]);
    expect(ids(await query(repo, attr("score").eq(2000)))).toEqual(["new"]);
    await scan.delete("new");
    expect(await query(repo, attr("eventId").eq("moved-event"))).toEqual([]);
    await expect(repo.update(created)).rejects.toThrow(NotFoundError);
    await expect(repo.delete("new")).rejects.toThrow(NotFoundError);
  });

  it("keeps hash and index consistent under conflicting concurrent creates", async () => {
    const outcomes = await Promise.allSettled(
      [repo, scan].map((r, i) =>
        r.create(
          new IndexedDelivery({
            id: "race",
            eventId: `race-${i}`,
            status: "pending",
            dueAt: new Date(),
            score: 800 + i,
          })
        )
      )
    );
    expect(
      outcomes.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    const rejected = outcomes.find(
      (result) => result.status === "rejected"
    ) as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);
    const winner = await repo.read("race");
    for (const event of ["race-0", "race-1"])
      expect(ids(await query(repo, attr("eventId").eq(event)))).toEqual(
        winner.eventId === event ? ["race"] : []
      );
    await repo.delete("race");
  });

  it("keeps scalar types, Unicode, and embedded separators distinct", async () => {
    const topics = ["a", "a\0b", "a!b", "é.作成", "💡", ""];
    for (let i = 0; i < topics.length; i++)
      await repo.create(
        new IndexedDelivery({
          id: `unicode-${i}`,
          eventId: topics[i],
          status: "pending",
          score: i,
          dueAt: new Date(),
        })
      );
    for (let i = 0; i < topics.length; i++)
      expect(ids(await query(repo, attr("eventId").eq(topics[i])))).toEqual([
        `unicode-${i}`,
      ]);
    for (let i = 0; i < topics.length; i++) await repo.delete(`unicode-${i}`);
  });

  it("aborts a backfill touched by another writer, falls back, and rebuilds safely", async () => {
    const fresh = await setupRedisAdapter(
      "backfill-race",
      "redis-backfill-race"
    );
    const freshRepo = new Repository(fresh.adapter, IndexedDelivery, true);
    const key = fresh.adapter.recordKey("indexed_deliveries");
    await fresh.adapter.client.hSet(
      key,
      "seed",
      serialize({ id: "seed", event_id: "before" })
    );
    const duplicate = fresh.adapter.client.duplicate.bind(fresh.adapter.client);
    const spy = jest
      .spyOn(fresh.adapter.client, "duplicate")
      .mockImplementationOnce((...args: any[]) => {
        const client = duplicate(...args);
        const watch = client.watch.bind(client);
        client.watch = async (keys: any) => {
          const result = await watch(keys);
          await fresh.adapter.client.hSet(
            key,
            "seed",
            serialize({ id: "seed", event_id: "after" })
          );
          return result;
        };
        return client as any;
      });
    try {
      expect(
        ids(
          await freshRepo.select().where(attr("eventId").eq("after")).execute()
        )
      ).toEqual(["seed"]);
      expect(
        await fresh.adapter.client.hGet(`${key}:__indexes_v1`, "fields")
      ).toBeNull();
      spy.mockRestore();
      await fresh.adapter.rebuildIndexes(IndexedDelivery);
      expect(
        await freshRepo.select().where(attr("eventId").eq("before")).execute()
      ).toEqual([]);
      expect(
        ids(
          await freshRepo.select().where(attr("eventId").eq("after")).execute()
        )
      ).toEqual(["seed"]);
    } finally {
      spy.mockRestore();
      await cleanupRedisTestResources(fresh);
    }
  });

  it("preserves double precision when Lua updates numeric indexes", async () => {
    const scores = [
      Number("1.1234567890123456"),
      1.123456789012346,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      1e-200,
      1e200,
    ];
    for (let i = 0; i < scores.length; i++)
      await repo.create(
        new IndexedDelivery({
          id: `precision-${i}`,
          eventId: "precision",
          status: "pending",
          dueAt: new Date(),
          score: scores[i],
        })
      );
    for (const score of scores) {
      for (const condition of [
        attr("score").eq(score),
        attr("score").gt(score),
        attr("score").lte(score),
      ])
        expect(ids(await query(repo, condition))).toEqual(
          ids(await query(scan, condition))
        );
    }
    for (let i = 0; i < scores.length; i++) await repo.delete(`precision-${i}`);
  });

  it("commits buffered writes into indexes created after the transaction began", async () => {
    const fresh = await setupRedisAdapter("late-index", "redis-late-index");
    const freshRepo = new Repository(fresh.adapter, IndexedDelivery, true);
    const key = fresh.adapter.recordKey("indexed_deliveries");
    await fresh.adapter.client.hSet(
      key,
      "late",
      serialize({ id: "late", event_id: "before" })
    );
    const lock = fresh.adapter.transactionLock();
    const ctx = new Context().accumulate({
      logger: Logging.get(),
      operation: OperationKeys.UPDATE,
    } as any);
    await lock.begin(ctx);
    ctx.cache.put("transactionLock", lock);
    try {
      await fresh.adapter.update(
        IndexedDelivery,
        "late",
        { id: "late", event_id: "after" },
        ctx
      );
      await fresh.adapter.rebuildIndexes(IndexedDelivery);
      await lock.commit(ctx);
      expect(
        ids(
          await freshRepo.select().where(attr("eventId").eq("after")).execute()
        )
      ).toEqual(["late"]);
      expect(
        await freshRepo.select().where(attr("eventId").eq("before")).execute()
      ).toEqual([]);
    } catch (error) {
      await lock.rollback(error as Error, ctx);
      throw error;
    } finally {
      await cleanupRedisTestResources(fresh);
    }
  });

  it("isolates indexed queries through adapter.for() configuration scopes", async () => {
    const scoped = adapter.for({ prefix: `${resources.prefix}:scoped` });
    const scopedRepo = new Repository(scoped, IndexedDelivery, true);
    try {
      await scopedRepo.create(
        new IndexedDelivery({
          id: "scoped",
          eventId: "only-scoped",
          status: "pending",
          dueAt: new Date(),
          score: 1,
        })
      );
      expect(
        ids(
          await scopedRepo
            .select()
            .where(attr("eventId").eq("only-scoped"))
            .execute()
        )
      ).toEqual(["scoped"]);
      expect(await query(repo, attr("eventId").eq("only-scoped"))).toEqual([]);
      await scopedRepo.delete("scoped");
    } finally {
      repo = new Repository(adapter, IndexedDelivery, true);
    }
  });

  it("preserves indexed order, projection, counts, aggregates, and pagination", async () => {
    const condition = attr("eventId").eq("event-7");
    const indexed = await repo
      .select(["id", "score"])
      .where(condition)
      .orderBy("score", OrderDirection.DSC)
      .limit(3)
      .offset(2)
      .execute();
    const expected = await scan
      .select(["id", "score"])
      .where(condition)
      .orderBy("score", OrderDirection.DSC)
      .limit(3)
      .offset(2)
      .execute();
    expect(indexed).toEqual(expected);
    expect(await repo.count().where(condition).execute()).toBe(10);
    expect(await repo.sum("score").where(condition).execute()).toBe(
      await scan.sum("score").where(condition).execute()
    );
    const revert = jest.spyOn(adapter, "revert");
    try {
      expect(await repo.count().execute()).toBe(300);
      expect(revert).not.toHaveBeenCalled();
    } finally {
      revert.mockRestore();
    }
    const paginator = await repo
      .select()
      .where(condition)
      .orderBy("score", OrderDirection.ASC)
      .paginate(3);
    expect((await paginator.page(1)).map((row) => row.score)).toEqual([
      7, 37, 67,
    ]);
    expect((await paginator.next()).map((row) => row.score)).toEqual([
      97, 127, 157,
    ]);
    expect(paginator.count).toBe(10);
    const empty = await repo
      .select()
      .where(attr("eventId").eq("none"))
      .paginate(3);
    expect(await empty.page()).toEqual([]);
    expect(empty.count).toBe(0);
    expect(await empty.page()).toEqual([]);
  });

  it("merges buffered writes for transactional queries and updates indexes at commit only", async () => {
    const lock = adapter.transactionLock();
    const ctx = new Context().accumulate({
      logger: Logging.get(),
      operation: OperationKeys.UPDATE,
    } as any);
    await lock.begin(ctx);
    ctx.cache.put("transactionLock", lock);
    try {
      const row = await repo.read("d-7");
      row.eventId = "tx-event";
      await repo.update(row, ctx);
      expect(
        ids(
          await repo.select().where(attr("eventId").eq("tx-event")).execute(ctx)
        )
      ).toEqual(["d-7"]);
      expect(await query(scan, attr("eventId").eq("tx-event"))).toEqual([]);
      await lock.commit(ctx);
    } catch (error) {
      await lock.rollback(error as Error, ctx);
      throw error;
    }
    expect(ids(await query(repo, attr("eventId").eq("tx-event")))).toEqual([
      "d-7",
    ]);
    const rolledBack = adapter.transactionLock();
    const rollbackCtx = new Context().accumulate({
      logger: Logging.get(),
      operation: OperationKeys.UPDATE,
    } as any);
    await rolledBack.begin(rollbackCtx);
    rollbackCtx.cache.put("transactionLock", rolledBack);
    await repo.delete("d-7", rollbackCtx);
    await rolledBack.rollback(new Error("test rollback"), rollbackCtx);
    expect(ids(await query(repo, attr("eventId").eq("tx-event")))).toEqual([
      "d-7",
    ]);
    await repo.delete("d-7");
    expect(await query(repo, attr("eventId").eq("tx-event"))).toEqual([]);
  });
});
