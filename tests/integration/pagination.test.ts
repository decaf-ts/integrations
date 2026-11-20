import { it } from "@decaf-ts/for-testing";
import { describe, expect, beforeAll, afterAll, jest } from "@jest/globals";
import {
  OrderDirection,
  Paginator,
  Repository,
  type ContextualArgs,
} from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import { RedisAdapter, type RedisContext } from "../../src/redis";
import {
  cleanupRedisTestResources,
  setupRedisAdapter,
  RedisTestResources,
} from "../helpers/redis";
import { countries, RedisCountryModel } from "./models";

Model.setBuilder(Model.fromModel);

jest.setTimeout(60000);

describe("Redis pagination", () => {
  let resources: RedisTestResources;
  let repo: Repository<RedisCountryModel, RedisAdapter>;

  const size = 25;

  beforeAll(async () => {
    resources = await setupRedisAdapter("pagination");
    repo = new Repository(resources.adapter, RedisCountryModel);
    const created = await repo.createAll(countries(10));
    expect(created).toHaveLength(10);
  });

  afterAll(async () => {
    await cleanupRedisTestResources(resources);
  });

  it("sorts records by an indexed property", async () => {
    const sorted = await repo
      .select()
      .orderBy(["id", OrderDirection.ASC])
      .execute();
    expect(sorted).toHaveLength(10);
    expect(sorted.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("paginates through the result set", async () => {
    const paginator: Paginator<RedisCountryModel> = await repo
      .select()
      .orderBy(["id", OrderDirection.DSC])
      .paginate(size);

    expect(paginator).toBeDefined();
    expect(paginator.size).toEqual(size);
    expect(paginator.current).toBeUndefined();

    const page1 = await paginator.page();
    expect(page1.map((c) => c.id)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(paginator.current).toEqual(1);
  });

  it("advances page by page with next()", async () => {
    const paginator: Paginator<RedisCountryModel> = await repo
      .select()
      .orderBy(["id", OrderDirection.ASC])
      .paginate(3);

    const first = await paginator.page();
    expect(first.map((c) => c.id)).toEqual([1, 2, 3]);

    const second = await paginator.next();
    expect(second.map((c) => c.id)).toEqual([4, 5, 6]);

    const third = await paginator.next();
    expect(third.map((c) => c.id)).toEqual([7, 8, 9]);

    const fourth = await paginator.next();
    expect(fourth.map((c) => c.id)).toEqual([10]);
  });

  it("gets the first page and total from one query and preserves page bounds", async () => {
    const paginator = await repo
      .select()
      .orderBy("id", OrderDirection.ASC)
      .paginate(3);
    const load = jest.spyOn(resources.adapter.client, "hGetAll");
    try {
      expect((await paginator.page(1)).map((row) => row.id)).toEqual([1, 2, 3]);
      expect(paginator.count).toBe(10);
      expect(paginator.total).toBe(4);
      expect(load).toHaveBeenCalledTimes(1);
      expect((await paginator.page(4)).map((row) => row.id)).toEqual([10]);
      expect(load).toHaveBeenCalledTimes(2);
      await expect(paginator.page(5)).rejects.toThrow();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      load.mockRestore();
    }
  });

  it("counts an empty result once and keeps repeated reads empty", async () => {
    const paginator = await repo
      .select()
      .where(repo.attr("id").eq(-1))
      .paginate(3);
    const reads = jest.spyOn(resources.adapter.client, "evalSha");
    try {
      expect(await paginator.page()).toEqual([]);
      expect(paginator.count).toBe(0);
      expect(paginator.total).toBe(0);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(await paginator.page()).toEqual([]);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("preserves the count fallback for custom raw results without count metadata", async () => {
    const adapter = resources.adapter;
    const original = adapter.raw.bind(adapter);
    const raw = jest
      .spyOn(adapter, "raw")
      .mockImplementation(async (...args: any[]) => {
        const result = await original(
          args[0],
          args[1],
          ...(args.slice(2) as ContextualArgs<RedisContext>)
        );
        if (args[1] === false) delete (result as any).count;
        return result as any;
      });
    try {
      const paginator = await repo
        .select()
        .orderBy("id", OrderDirection.ASC)
        .paginate(3);
      expect((await paginator.page(1)).map((row) => row.id)).toEqual([1, 2, 3]);
      expect(paginator.count).toBe(10);
      expect(paginator.total).toBe(4);
      expect((await paginator.page(4)).map((row) => row.id)).toEqual([10]);
    } finally {
      raw.mockRestore();
    }
  });
});
