import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import {
  Adapter,
  BaseModel,
  Condition,
  OrderDirection,
  PersistenceKeys,
  Repository,
  column,
  pk,
  table,
} from "@decaf-ts/core";
import { OperationKeys, type PrimaryKeyType } from "@decaf-ts/db-decorators";
import {
  Model,
  date,
  model,
  required,
  type ModelArg,
} from "@decaf-ts/decorator-validation";
import { Metadata, uses, type Constructor } from "@decaf-ts/decoration";
import {
  RedisAdapter,
  RedisFlavour,
  deserialize,
  serialize,
  type RedisContext,
} from "../../src/redis";
import {
  cleanupRedisTestResources,
  setupRedisAdapter,
  type RedisTestResources,
} from "../helpers/redis";

Model.setBuilder(Model.fromModel);
jest.setTimeout(60_000);

@uses(RedisFlavour)
@table("hydration_probe")
@model()
class HydrationProbe extends BaseModel {
  static constructed = 0;
  static assigned = 0;
  @pk({ type: Number, generated: false })
  id!: number;
  @column("stored_name")
  @required()
  name!: string;
  @column()
  label!: string;
  @column()
  @date("yyyy/MM/dd")
  truncatedAt!: Date;
  @column()
  optional?: string = "constructor-default";
  @column()
  payload!: Record<string, unknown>;

  constructor(arg?: ModelArg<HydrationProbe>) {
    super(arg);
    HydrationProbe.constructed++;
    let label: string | undefined;
    Object.defineProperty(this, "label", {
      enumerable: true,
      configurable: true,
      get: () => label,
      set: (value: string | undefined) => {
        HydrationProbe.assigned++;
        label = value?.toUpperCase();
      },
    });
  }
}

describe("Redis batch hydration", () => {
  let resources: RedisTestResources;
  let repo: Repository<HydrationProbe, RedisAdapter>;
  const records: Record<string, string> = {};

  beforeAll(async () => {
    resources = await setupRedisAdapter("hydration", "redis-hydration");
    repo = new Repository(resources.adapter, HydrationProbe, true);
    for (let i = 1; i <= 20; i++)
      records[String(i)] = serialize({
        id: i,
        stored_name: `name-${i}`,
        label: `label-${i}`,
        optional: null,
        truncatedAt: new Date("2024-05-06T07:08:09.123Z"),
        createdAt: new Date("2024-05-06T07:08:09.123Z"),
        updatedAt: new Date("2024-05-06T07:08:09.123Z"),
        payload: { nested: null },
        [PersistenceKeys.METADATA]: { revision: i },
      });
    await resources.adapter.client.hSet(
      resources.adapter.recordKey("hydration_probe"),
      records
    );
  });
  afterAll(async () => {
    await cleanupRedisTestResources(resources);
  });

  it("matches core hydration while preserving constructors, setters, date formats, NULLs and metadata", async () => {
    const adapter = resources.adapter;
    const { ctx } = await adapter["logCtx"](
      [HydrationProbe],
      OperationKeys.READ,
      true
    );
    const expected = Adapter.prototype.revert.call(
      adapter,
      deserialize(records["1"]),
      HydrationProbe,
      1,
      undefined,
      ctx
    ) as HydrationProbe;
    HydrationProbe.constructed = 0;
    HydrationProbe.assigned = 0;
    const columns = jest.spyOn(Model, "columnName");
    try {
      const rows = await repo
        .select()
        .orderBy("id", OrderDirection.ASC)
        .execute();
      expect(rows).toHaveLength(20);
      expect(HydrationProbe.constructed).toBe(20);
      expect(HydrationProbe.assigned).toBeGreaterThanOrEqual(20);
      expect(columns.mock.calls.length).toBeLessThan(40);
      const row = rows[0];
      expect(row).toBeInstanceOf(HydrationProbe);
      expect(row.name).toBe(expected.name);
      expect(row.label).toBe(expected.label);
      expect(row.label).toBe("LABEL-1");
      expect(row.optional).toBeUndefined();
      expect(row.payload).toEqual({ nested: null });
      expect(row.truncatedAt.getTime()).toBe(expected.truncatedAt.getTime());
      expect(row.truncatedAt.toISOString()).toBe(
        expected.truncatedAt.toISOString()
      );
      expect(row.createdAt.getTime()).toBe(expected.createdAt.getTime());
      expect(row.hasErrors()).toBeUndefined();
      expect(
        Object.getOwnPropertyDescriptor(row, PersistenceKeys.METADATA)
          ?.enumerable
      ).toBe(false);
      expect((row as any)[PersistenceKeys.METADATA]).toEqual({ revision: 1 });
      row.label = "changed";
      expect(row.label).toBe("CHANGED");
    } finally {
      columns.mockRestore();
    }
  });

  it("observes mapping changes between queries instead of retaining stale schema caches", async () => {
    const adapter = resources.adapter;
    const first = await repo
      .select()
      .where(Condition.attribute<HydrationProbe>("id").eq(1))
      .execute();
    expect(first[0].name).toBe("name-1");
    const key = Metadata.key(PersistenceKeys.COLUMN, "name");
    const original = Metadata.get(HydrationProbe, key);
    try {
      Metadata.set(HydrationProbe, key, "new_name");
      await adapter.client.hSet(
        adapter.recordKey("hydration_probe"),
        "1",
        serialize({ ...deserialize(records["1"]), new_name: "remapped" })
      );
      const next = await repo
        .select()
        .where(Condition.attribute<HydrationProbe>("id").eq(1))
        .execute();
      expect(next[0].name).toBe("remapped");
    } finally {
      Metadata.set(HydrationProbe, key, original);
    }
  });

  it("retains grouped pagination counts when the count and page share a query", async () => {
    const paginator = await repo.select().groupBy("optional").paginate(1);
    const reads = jest.spyOn(resources.adapter.client, "hGetAll");
    try {
      const groups = (await paginator.page(1)) as unknown as Record<
        string,
        HydrationProbe[]
      >;
      expect(Object.keys(groups)).toHaveLength(1);
      expect(Object.values(groups)[0]).toHaveLength(20);
      expect(paginator.count).toBe(1);
      expect(paginator.total).toBe(1);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("preserves overridden adapter reversion hooks", async () => {
    class CustomRedis extends RedisAdapter {
      rebuilt = 0;
      override revert<M extends Model>(
        obj: Record<string, any>,
        clazz: Constructor<M>,
        id: PrimaryKeyType,
        transient?: Record<string, any>,
        ...args: [...any[], RedisContext]
      ): M {
        this.rebuilt++;
        const row = super.revert(obj, clazz, id, transient, ...args);
        (row as any).name = `custom:${(row as any).name}`;
        return row;
      }
    }
    const adapter = new CustomRedis(
      { url: resources.url, prefix: resources.prefix },
      "redis-custom-hydration"
    );
    await adapter.initialize();
    try {
      const { ctx } = await adapter["logCtx"](
        [HydrationProbe],
        OperationKeys.READ,
        true
      );
      const rows = await adapter.raw<HydrationProbe[], true>(
        {
          from: HydrationProbe,
          select: undefined,
          condition: Condition.attribute<HydrationProbe>("id").eq(1),
          where: () => true,
        },
        true,
        ctx
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe("custom:name-1");
      expect(adapter.rebuilt).toBe(1);
    } finally {
      await adapter.shutdown();
    }
  });
});
