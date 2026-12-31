import { jest } from "@jest/globals";
import { InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagService,
} from "../../src/feature-flags";

// FeatureFlagService is an @service singleton; clone the registry so each test
// observes a genuinely fresh instance while the service's class definition
// stays registered (reset() drops the definition, so `new` yields an
// uninitialized object without field initializers).
beforeEach(() => Injectables.setRegistry(Injectables.clone()));

type Row = Record<string, any>;

function matchCondition(condition: any, row: Row): boolean {
  if (!condition || typeof condition !== "object") return true;
  const { attr1, operator, comparison } = condition;
  if (operator === "AND") {
    return matchCondition(attr1, row) && matchCondition(comparison, row);
  }
  if (operator === "OR") {
    return matchCondition(attr1, row) || matchCondition(comparison, row);
  }
  const field =
    typeof attr1 === "string" ? attr1 : (attr1?.attr1 as string | undefined);
  if (!field) return true;
  if (operator === "EQUAL") return row[field] === comparison;
  if (operator === "IN") {
    return Array.isArray(comparison) && comparison.includes(row[field]);
  }
  return true;
}

function createAccessRepository(initial: Row[]) {
  const rows = initial.map((row) => ({ ...row }));
  const calls = { create: [] as Row[], update: [] as Row[], delete: [] as string[] };
  return {
    rows: () => rows,
    calls,
    select: () => ({
      where: (condition: any) => ({
        execute: async () => rows.filter((row) => matchCondition(condition, row)),
      }),
      execute: async () => rows.map((row) => ({ ...row })),
    }),
    create: async (model: any) => {
      const row = { ...(model as object) } as Row;
      row.id ??= `access-${rows.length + 1}`;
      rows.push(row);
      calls.create.push({ ...row });
      return row;
    },
    update: async (model: any) => {
      const row = { ...(model as object) } as Row;
      const index = rows.findIndex((entry) => entry.id === row.id);
      rows[index] = row;
      calls.update.push({ ...row });
      return row;
    },
    delete: async (id: string) => {
      const index = rows.findIndex((entry) => entry.id === id);
      const [removed] = rows.splice(index, 1);
      calls.delete.push(id);
      return removed;
    },
  };
}

function createFeatureRepository(initial: Row[]) {
  let rows = initial.map((row) => ({ ...row }));
  const counters = { select: 0, where: 0 };
  return {
    rows: () => rows,
    setRows(next: Row[]) {
      rows = next.map((row) => ({ ...row }));
    },
    counters,
    select: () => {
      counters.select += 1;
      return {
        where: (condition: any) => {
          counters.where += 1;
          return {
            execute: async () =>
              rows.filter((row) => matchCondition(condition, row)),
          };
        },
        execute: async () => rows.map((row) => ({ ...row })),
      };
    },
  };
}

class StaticReader extends EnvironmentFeatureFlagReader {
  constructor(private readonly registry: Record<string, unknown>) {
    super();
  }
  override async read() {
    return { ...this.registry } as any;
  }
}

describe("FeatureFlagService access queries and mutations", () => {
  function serviceWithAccess(rows: Row[]) {
    const repository = createAccessRepository(rows);
    const service = new FeatureFlagService();
    (service as any).accessRepository = repository;
    return { service, repository };
  }

  it("filters access rows by singular and plural feature keys", async () => {
    const { service } = serviceWithAccess([
      { id: "a", featureKey: "featureAlpha", subjectType: "user", subjectKey: "u1", enabled: true },
      { id: "b", featureKey: "featureBeta", subjectType: "user", subjectKey: "u1", enabled: true },
      { id: "c", featureKey: "featureGamma", subjectType: "user", subjectKey: "u2", enabled: true },
    ]);

    const singular = await service.listFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
      featureKey: "featureAlpha",
    });
    expect(singular.map((row) => row.featureKey)).toEqual(["featureAlpha"]);

    const plural = await service.listFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
      featureKeys: ["featureAlpha", "featureBeta"],
    });
    expect(plural.map((row) => row.featureKey).sort()).toEqual([
      "featureAlpha",
      "featureBeta",
    ]);

    const all = await service.listFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(all.map((row) => row.featureKey).sort()).toEqual([
      "featureAlpha",
      "featureBeta",
    ]);
  });

  it("throws NotFoundError from findFeatureAccess for an unknown key", async () => {
    const { service } = serviceWithAccess([
      { id: "a", featureKey: "featureAlpha", subjectType: "user", subjectKey: "u1", enabled: true },
    ]);
    await expect(
      service.findFeatureAccess({
        subjectType: "user",
        subjectKey: "u1",
        featureKey: "featureMissing",
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("grant/revoke mutate only the matching feature row when the subject has two", async () => {
    const beta = {
      id: "b",
      featureKey: "featureBeta",
      subjectType: "user",
      subjectKey: "u1",
      enabled: true,
      metadata: { keep: true },
    };
    const { service, repository } = serviceWithAccess([
      { id: "a", featureKey: "featureAlpha", subjectType: "user", subjectKey: "u1", enabled: true },
      beta,
    ]);

    const granted = await service.grantFeatureAccess({
      featureKey: "featureAlpha",
      subjectType: "user",
      subjectKey: "u1",
      enabled: false,
    });
    expect(granted.featureKey).toBe("featureAlpha");
    expect(granted.enabled).toBe(false);
    expect(repository.calls.update).toHaveLength(1);
    expect(repository.calls.update[0]).toMatchObject({ id: "a", enabled: false });
    // the other feature row is untouched
    expect(repository.rows().find((row) => row.id === "b")).toEqual(beta);

    await service.revokeFeatureAccess({
      featureKey: "featureAlpha",
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(repository.calls.delete).toEqual(["a"]);
    expect(repository.rows().map((row) => row.id)).toEqual(["b"]);
    expect(repository.rows()[0]).toEqual(beta);
  });

  it("creates a new access row when none exists", async () => {
    const { service, repository } = serviceWithAccess([]);
    await service.grantFeatureAccess({
      featureKey: "featureAlpha",
      subjectType: "user",
      subjectKey: "u1",
      enabled: true,
    });
    expect(repository.calls.create).toHaveLength(1);
    expect(repository.calls.create[0]).toMatchObject({ featureKey: "featureAlpha" });
  });
});

describe("FeatureFlagService snapshots and subject resolution", () => {
  const featureRows: Row[] = [
    { key: "featureAlpha", enabled: true, config: true },
    { key: "featureBeta", enabled: true, config: { rolloutPercent: 25 } },
  ];
  const accessRows: Row[] = [
    { id: "a", featureKey: "featureAlpha", subjectType: "user", subjectKey: "u1", enabled: true },
    { id: "b", featureKey: "featureBeta", subjectType: "user", subjectKey: "u1", enabled: true },
    { id: "c", featureKey: "featureGamma", subjectType: "user", subjectKey: "u1", enabled: true },
  ];

  function initializedService(
    repository = createFeatureRepository(featureRows),
    options: Record<string, unknown> = {}
  ) {
    const service = new FeatureFlagService();
    const accessRepository = createAccessRepository(accessRows);
    (service as any).accessRepository = accessRepository;
    return service
      .initialize({
        reader: new StaticReader({
          featureAlpha: true,
          featureBeta: { rolloutPercent: 25 },
          featureGamma: true,
        }),
        repository: repository as any,
        ...options,
      })
      .then(() => ({ service, repository, accessRepository }));
  }

  it("resolves from the merged cached snapshot (D02) without re-reading the repository", async () => {
    const { service, repository, accessRepository } = await initializedService();

    const resolved = await service.resolveFeatureFlagsForSubject({
      subjectType: "user",
      subjectKey: "u1",
    });

    expect(resolved).toEqual({
      featureAlpha: true,
      featureBeta: { rolloutPercent: 25 },
      // environment-only key is retained when access is granted
      featureGamma: true,
    });
    expect(accessRepository.calls).toBeDefined();
    // one repository read happened during initialize; none during resolution
    expect(repository.counters.select).toBe(1);
    expect(repository.counters.where).toBe(0);
  });

  it("deep-clones the cached snapshot returned to callers (D16)", async () => {
    const { service } = await initializedService();

    const first = await service.resolveFeatureFlags();
    (first as any).featureBeta.rolloutPercent = 99;
    (first as any).featureAlpha = false;

    const second = await service.resolveFeatureFlags();
    expect(second).toEqual({
      featureAlpha: true,
      featureBeta: { rolloutPercent: 25 },
      featureGamma: true,
    });

    const subject = await service.resolveFeatureFlagsForSubject({
      subjectType: "user",
      subjectKey: "u1",
    });
    (subject as any).featureAlpha = false;
    const subjectAgain = await service.resolveFeatureFlagsForSubject({
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(subjectAgain.featureAlpha).toBe(true);
  });

  it("fails closed and records the error on repository failure by default (D04)", async () => {
    const failure = new Error("repository offline");
    const repository = {
      select: () => {
        throw failure;
      },
    };
    const onRepositoryError = jest.fn();
    const service = new FeatureFlagService();

    await expect(
      service.initialize({
        reader: new StaticReader({ featureAlpha: true }),
        repository: repository as any,
        onRepositoryError,
      })
    ).rejects.toBeInstanceOf(InternalError);

    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(onRepositoryError).toHaveBeenCalledWith(failure);
    expect(() => service.isEnabled("featureAlpha")).toThrow(/PROVIDER_NOT_READY/);
  });

  it("keeps the environment snapshot and reports the failure under the ignore policy (D04)", async () => {
    const failure = new Error("repository offline");
    const repository = {
      select: () => {
        throw failure;
      },
    };
    const onRepositoryError = jest.fn();
    const service = new FeatureFlagService();

    await service.initialize({
      reader: new StaticReader({ featureAlpha: true, featureBeta: false }),
      repository: repository as any,
      repositoryFailurePolicy: "ignore",
      onRepositoryError,
    });

    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(onRepositoryError).toHaveBeenCalledWith(failure);
    expect(service.isEnabled("featureAlpha")).toBe(true);
    expect(await service.resolveFeatureFlags()).toEqual({
      featureAlpha: true,
      featureBeta: false,
    });
  });

  it("refreshes atomically on demand and after cacheTtlMs", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000);

    const repository = createFeatureRepository(featureRows);
    const { service } = await initializedService(repository, { cacheTtlMs: 1_000 });

    repository.setRows([
      { key: "featureAlpha", enabled: false, config: false },
      { key: "featureBeta", enabled: true, config: { rolloutPercent: 25 } },
    ]);

    // within the TTL the cached snapshot is served
    now.mockReturnValue(1_500);
    expect((await service.resolveFeatureFlags()).featureAlpha).toBe(true);

    // explicit refreshSnapshot picks up the change immediately
    now.mockReturnValue(1_600);
    await service.refreshSnapshot();
    expect((await service.resolveFeatureFlags()).featureAlpha).toBe(false);

    repository.setRows([{ key: "featureAlpha", enabled: true, config: true }]);
    // after the TTL expires the next read refreshes
    now.mockReturnValue(3_000);
    expect((await service.resolveFeatureFlags()).featureAlpha).toBe(true);
    expect(service.providerStatus).toBe("READY");

    now.mockRestore();
  });

  it("throws PROVIDER_NOT_READY from synchronous reads before initialization", () => {
    const service = new FeatureFlagService();
    expect(() => service.isEnabled("featureAlpha")).toThrow(InternalError);
    expect(() => service.isEnabled("featureAlpha")).toThrow(/PROVIDER_NOT_READY/);
  });
});
