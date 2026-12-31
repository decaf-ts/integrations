import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagService,
} from "../../src/feature-flags";

beforeEach(() => Injectables.setRegistry(Injectables.clone()));

type Row = Record<string, any>;

function cloneRow(row: Row): Row {
  return {
    ...row,
    config:
      row.config && typeof row.config === "object"
        ? { ...row.config }
        : row.config,
  };
}

function createFeatureRepository(initial: Row[]) {
  const rows = initial.map(cloneRow);
  let idCounter = 0;
  const calls = {
    create: [] as Row[],
    update: [] as Row[],
    delete: [] as string[],
  };
  return {
    rows: () => rows.map(cloneRow),
    calls,
    _adapter: {
      logCtx: () => {
        const result: any = {
          log: { action: () => undefined },
          ctxArgs: [undefined],
        };
        result.for = () => result;
        return result;
      },
    },
    select() {
      return {
        execute: async () => rows.map(cloneRow),
      };
    },
    async findOneBy(key: string, value: any) {
      const found = rows.find((row) => row[key] === value);
      return found ? cloneRow(found) : undefined;
    },
    async create(model: any) {
      const row = cloneRow({ ...model } as Row);
      row.id ??= `flag-${++idCounter}`;
      rows.push(row);
      calls.create.push(cloneRow(row));
      return cloneRow(row);
    },
    async update(model: any) {
      const row = cloneRow({ ...model } as Row);
      const index = rows.findIndex((entry) => entry.id === row.id);
      if (index >= 0) rows[index] = row;
      calls.update.push(cloneRow(row));
      return cloneRow(row);
    },
    async delete(id: any) {
      const index = rows.findIndex((entry) => entry.id === id);
      const removed = index >= 0 ? rows.splice(index, 1)[0] : undefined;
      calls.delete.push(String(id));
      return removed ? cloneRow(removed) : removed;
    },
  };
}

class MutableReader extends EnvironmentFeatureFlagReader {
  constructor(public registry: Record<string, unknown>) {
    super();
  }
  override async read() {
    return { ...this.registry } as any;
  }
}

describe("FeatureFlagService.syncFromEnvironment", () => {
  it("upserts present keys and disables vanished environment keys by default", async () => {
    const repository = createFeatureRepository([
      { id: "f-alpha", key: "featureAlpha", enabled: true, config: true },
      {
        id: "f-beta",
        key: "featureBeta",
        enabled: true,
        config: { rolloutPercent: 50 },
      },
      { id: "f-vanished", key: "featureVanished", enabled: true, config: true },
    ]);
    const reader = new MutableReader({
      featureAlpha: true,
      featureBeta: { rolloutPercent: 50 },
      featureVanished: true,
    });
    const service = new FeatureFlagService();
    await service.initialize({
      reader,
      repository: repository as any,
    });
    expect(service.isEnabled("featureVanished")).toBe(true);

    reader.registry = {
      featureAlpha: { rolloutPercent: 75 },
      featureNew: true,
    };
    const results = await service.syncFromEnvironment();

    expect(results.map((flag) => flag.key).sort()).toEqual([
      "featureAlpha",
      "featureNew",
    ]);

    const rows = repository.rows();
    expect(rows.map((row) => row.key).sort()).toEqual([
      "featureAlpha",
      "featureBeta",
      "featureNew",
      "featureVanished",
    ]);
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
    expect(byKey.featureAlpha).toMatchObject({
      enabled: true,
      config: { enabled: true, rolloutPercent: 75 },
    });
    expect(byKey.featureNew).toMatchObject({
      enabled: true,
      config: { enabled: true },
    });
    expect(byKey.featureBeta).toMatchObject({
      enabled: false,
      config: { enabled: false, rolloutPercent: 50 },
    });
    expect(byKey.featureVanished).toMatchObject({
      enabled: false,
      config: { enabled: false },
    });
    expect(repository.calls.create).toHaveLength(1);
    expect(repository.calls.create[0]).toMatchObject({
      key: "featureNew",
      enabled: true,
    });
    expect(repository.calls.delete).toEqual([]);

    expect(service.isEnabled("featureAlpha")).toBe(true);
    expect(service.isEnabled("featureNew")).toBe(true);
    expect(service.isEnabled("featureBeta")).toBe(false);
    expect(service.isEnabled("featureVanished")).toBe(false);
    expect(await service.resolveFeatureFlags()).toMatchObject({
      featureAlpha: { enabled: true, rolloutPercent: 75 },
      featureNew: { enabled: true },
      featureBeta: false,
      featureVanished: false,
    });

    // A subsequent refresh keeps the removed environment keys inactive.
    await service.refreshNow("manual");
    expect(service.isEnabled("featureBeta")).toBe(false);
    expect(service.isEnabled("featureVanished")).toBe(false);
  });

  it("deletes vanished environment rows when vanishedPolicy is delete", async () => {
    const repository = createFeatureRepository([
      { id: "f-alpha", key: "featureAlpha", enabled: true, config: true },
      { id: "f-beta", key: "featureBeta", enabled: true, config: true },
      { id: "f-vanished", key: "featureVanished", enabled: true, config: true },
    ]);
    const reader = new MutableReader({
      featureAlpha: true,
      featureBeta: true,
      featureVanished: true,
    });
    const service = new FeatureFlagService();
    await service.initialize({
      reader,
      repository: repository as any,
    });

    reader.registry = { featureAlpha: true };
    await service.syncFromEnvironment({ vanishedPolicy: "delete" });

    expect(repository.rows().map((row) => row.key)).toEqual(["featureAlpha"]);
    expect(repository.calls.delete.sort()).toEqual(["f-beta", "f-vanished"]);
    expect(service.isEnabled("featureAlpha")).toBe(true);
    expect(service.isEnabled("featureBeta")).toBe(false);
    expect(service.isEnabled("featureVanished")).toBe(false);
    expect(await service.resolveFeatureFlags()).toEqual({
      featureAlpha: { enabled: true },
    });

    await service.refreshNow("manual");
    expect(service.isEnabled("featureBeta")).toBe(false);
    expect(service.isEnabled("featureVanished")).toBe(false);
  });

  it("keeps upsert-only behavior when pruneVanished is false", async () => {
    const repository = createFeatureRepository([
      { id: "f-alpha", key: "featureAlpha", enabled: true, config: true },
      { id: "f-vanished", key: "featureVanished", enabled: true, config: true },
    ]);
    const reader = new MutableReader({
      featureAlpha: true,
      featureVanished: true,
    });
    const service = new FeatureFlagService();
    await service.initialize({
      reader,
      repository: repository as any,
    });

    reader.registry = { featureAlpha: true, featureNew: true };
    await service.syncFromEnvironment({ pruneVanished: false });

    const rows = repository.rows();
    expect(rows.map((row) => row.key).sort()).toEqual([
      "featureAlpha",
      "featureNew",
      "featureVanished",
    ]);
    expect(
      rows.find((row) => row.key === "featureVanished")
    ).toMatchObject({ enabled: true });
    expect(repository.calls.delete).toEqual([]);
    expect(service.isEnabled("featureNew")).toBe(true);
    expect(service.isEnabled("featureVanished")).toBe(true);
    expect(await service.resolveFeatureFlags()).toMatchObject({
      featureAlpha: { enabled: true },
      featureNew: { enabled: true },
      featureVanished: true,
    });
  });

  it("normalizes environment keys and updates existing rows instead of duplicating them", async () => {
    const repository = createFeatureRepository([
      { id: "f-alpha", key: "featureAlpha", enabled: true, config: true },
    ]);
    const reader = new MutableReader({ feature_alpha: true });
    const service = new FeatureFlagService();
    await service.initialize({
      reader,
      repository: repository as any,
    });

    reader.registry = { feature_alpha: false };
    const results = await service.syncFromEnvironment();

    expect(results).toHaveLength(1);
    expect(repository.rows()).toHaveLength(1);
    expect(repository.calls.create).toEqual([]);
    expect(repository.calls.update).toHaveLength(1);
    expect(repository.rows()[0]).toMatchObject({
      id: "f-alpha",
      key: "featureAlpha",
      enabled: false,
      config: { enabled: false },
    });
    expect(service.isEnabled("featureAlpha")).toBe(false);
  });
});
