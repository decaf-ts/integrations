import { jest } from "@jest/globals";
import { Context, PersistenceKeys, Repository } from "@decaf-ts/core";
import { Metadata } from "@decaf-ts/decoration";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  setRouteGateEvaluator as setNestRouteGateEvaluator,
} from "@decaf-ts/for-nest";
import {
  setRouteGateEvaluator as setExpressRouteGateEvaluator,
} from "@decaf-ts/for-express";
import {
  buildFeatureFlagAuditEntry,
  createFeatureFlagMetricsHandler,
  createFeatureFlagReadinessHandler,
  EnvironmentFeatureFlagReader,
  FeatureFlag,
  FeatureFlagAudit,
  FeatureFlagEngine,
  FeatureFlagMetrics,
  featureFlagMetrics,
  FeatureFlagRuntime,
  FeatureFlagService,
  getFeatureFlagProviderHealth,
  getFeatureFlagReadiness,
  InMemoryFeatureFlagProvider,
  instrumentFeatureFlagClient,
  resolveFeatureFlagActor,
} from "../../src/feature-flags";
import {
  createFeatureFlagRouteGateEvaluator as createNestRouteGateEvaluator,
  getFeatureFlagNestStatus,
  installFeatureFlagNestRouteGateEvaluator,
} from "../../src/feature-flags/nest";
import {
  createFeatureFlagRouteGateEvaluator as createExpressRouteGateEvaluator,
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "../../src/feature-flags/express";

beforeEach(() => Injectables.setRegistry(Injectables.clone()));

type Row = Record<string, any>;

function cloneRow(row: Row): Row {
  return {
    ...row,
    metadata:
      row.metadata && typeof row.metadata === "object"
        ? { ...row.metadata }
        : row.metadata,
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
    read: [] as string[],
  };
  return {
    rows: () => rows.map(cloneRow),
    calls,
    _adapter: {
      logCtx: () => {
        const result: any = {
          log: {
            action: () => undefined,
            debug: () => undefined,
            warn: () => undefined,
            info: () => undefined,
            error: () => undefined,
            verbose: () => undefined,
          },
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
    async read(id: any) {
      calls.read.push(String(id));
      const found = rows.find((row) => row.id === id);
      if (!found) return undefined;
      return cloneRow(found);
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

class StaticReader extends EnvironmentFeatureFlagReader {
  constructor(private readonly registry: Record<string, unknown> = {}) {
    super();
  }
  override async read() {
    return { ...this.registry } as any;
  }
}

async function initializedService(
  repository: ReturnType<typeof createFeatureRepository> = createFeatureRepository(
    []
  ),
  options: Record<string, unknown> = {}
) {
  const service = new FeatureFlagService();
  await service.initialize({
    reader: new StaticReader(),
    repository: repository as any,
    ...options,
  });
  return { service, repository };
}

function userContext(key: string, value: unknown): Context {
  return new Context().accumulate({ [key]: value } as any);
}

describe("FeatureFlag service audit trail", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("populates createdBy/updatedBy from a string user Context and records a create audit entry", async () => {
    const { service } = await initializedService();
    const created = await service.create(
      new FeatureFlag({
        key: "auditFlag",
        enabled: true,
        description: "initial",
        metadata: { safe: "value" },
        config: { rollout: 10 },
      }),
      userContext("user", "alice")
    );

    expect(created.createdBy).toBe("alice");
    expect(created.updatedBy).toBe("alice");

    const trail = service.listAuditTrail();
    expect(trail).toHaveLength(1);
    const entry = trail[0];
    expect(entry).toBeInstanceOf(FeatureFlagAudit);
    expect(entry).toMatchObject({
      flagKey: "auditFlag",
      action: "create",
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
      previous: undefined,
    });
    expect(entry.next).toMatchObject({
      id: created.id,
      key: "auditFlag",
      enabled: true,
      description: "initial",
      metadata: { safe: "value" },
      config: { rollout: 10 },
      createdBy: "alice",
      updatedBy: "alice",
    });
    expect(entry.changes).toMatchObject({
      key: { from: undefined, to: "auditFlag" },
      enabled: { from: undefined, to: true },
    });
    expect(entry.changes.id).toBeUndefined();
    expect(entry.changes.updatedBy).toBeUndefined();
    expect(entry.id).toBeTruthy();
    expect(entry.createdAt).toBeInstanceOf(Date);
  });

  it("preserves createdBy on update and resolves actor from an object user id", async () => {
    const repository = createFeatureRepository([
      {
        id: "flag-1",
        key: "auditFlag",
        enabled: true,
        description: "initial",
        createdBy: "creator",
        updatedBy: "creator",
        config: { rollout: 10 },
      },
    ]);
    const { service } = await initializedService(repository);

    const updated = await service.update(
      new FeatureFlag({
        id: "flag-1",
        key: "auditFlag",
        enabled: false,
        description: "changed",
        config: { rollout: 25 },
      }),
      userContext("user", { id: "user-123" })
    );

    expect(updated.createdBy).toBe("creator");
    expect(updated.updatedBy).toBe("user-123");
    expect(repository.calls.update[0]).toMatchObject({
      id: "flag-1",
      createdBy: "creator",
      updatedBy: "user-123",
    });

    const trail = service.listAuditTrail("auditFlag");
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      flagKey: "auditFlag",
      action: "update",
      actor: "user-123",
      enabled: false,
    });
    expect(trail[0].previous).toMatchObject({
      key: "auditFlag",
      enabled: true,
      createdBy: "creator",
    });
    expect(trail[0].next).toMatchObject({
      key: "auditFlag",
      enabled: false,
      createdBy: "creator",
      updatedBy: "user-123",
    });
    expect(trail[0].changes).toMatchObject({
      enabled: { from: true, to: false },
      description: { from: "initial", to: "changed" },
      config: { from: { rollout: 10 }, to: { rollout: 25 } },
    });
    expect(trail[0].changes.updatedBy).toBeUndefined();
    expect(trail[0].changes.createdBy).toBeUndefined();
  });

  it("resolves a UUID Context fallback on delete and records a delete audit entry from the previous snapshot", async () => {
    const repository = createFeatureRepository([
      {
        id: "flag-1",
        key: "auditFlag",
        enabled: true,
        description: "to remove",
        createdBy: "creator",
        updatedBy: "creator",
        metadata: { token: "secret-value", safe: "ok" },
      },
    ]);
    const { service } = await initializedService(repository);

    const deleted = await service.delete(
      "flag-1",
      userContext("UUID", "uuid-456")
    );
    expect(deleted.key).toBe("auditFlag");
    expect(repository.calls.read).toContain("flag-1");
    expect(repository.calls.delete).toEqual(["flag-1"]);

    const trail = service.listAuditTrail();
    expect(trail).toHaveLength(1);
    const entry = trail[0];
    expect(entry).toMatchObject({
      flagKey: "auditFlag",
      action: "delete",
      actor: "uuid-456",
      enabled: true,
    });
    expect(entry.next).toBeUndefined();
    expect(entry.previous).toMatchObject({
      key: "auditFlag",
      enabled: true,
      metadata: { token: "[REDACTED]", safe: "ok" },
    });
    expect(entry.changes.enabled).toEqual({ from: true, to: undefined });
  });

  it("redacts sensitive keys in metadata/config snapshots and changes", async () => {
    const { service } = await initializedService();
    const created = await service.create(
      new FeatureFlag({
        key: "redactionFlag",
        enabled: true,
        metadata: {
          apiKey: "key-1",
          api_key: "key-2",
          nested: {
            password: "p",
            token: "t",
            secret: "s",
            authorization: "Bearer x",
            credential: "c",
            privateKey: "pk",
            private_key: "pk2",
            session: "sess",
            cookie: "ck",
            safe: "visible",
          },
        },
        config: {
          enabled: true,
          secret: "config-secret",
          nested: { token: "nested-token", mode: "safe" },
        },
      })
    );

    const entry = service.listAuditTrail("redactionFlag")[0];
    expect(entry.next?.metadata).toEqual({
      apiKey: "[REDACTED]",
      api_key: "[REDACTED]",
      nested: {
        password: "[REDACTED]",
        token: "[REDACTED]",
        secret: "[REDACTED]",
        authorization: "[REDACTED]",
        credential: "[REDACTED]",
        privateKey: "[REDACTED]",
        private_key: "[REDACTED]",
        session: "[REDACTED]",
        cookie: "[REDACTED]",
        safe: "visible",
      },
    });
    expect(entry.next?.config).toEqual({
      enabled: true,
      secret: "[REDACTED]",
      nested: { token: "[REDACTED]", mode: "safe" },
    });
    expect(JSON.stringify(entry.changes)).not.toContain("key-1");
    expect(JSON.stringify(entry.changes)).not.toContain("config-secret");
    expect(entry.changes.metadata?.to).toEqual(entry.next?.metadata);
    expect(created.metadata?.apiKey).toBe("key-1");
  });

  it("persists audit entries through an injected auditRepository and adopts the persisted id", async () => {
    const { service } = await initializedService();
    const auditRepository = {
      create: jest.fn(async (model: any) => {
        return { ...model, id: "persisted-audit-1" };
      }),
    };
    (service as any).auditRepository = auditRepository;

    const created = await service.create(
      new FeatureFlag({
        key: "persistedFlag",
        enabled: true,
        metadata: { secret: "hide-me" },
      }),
      userContext("user", "alice")
    );

    expect(auditRepository.create).toHaveBeenCalledTimes(1);
    const persistedArg = auditRepository.create.mock.calls[0][0] as any;
    expect(persistedArg).toBeInstanceOf(FeatureFlagAudit);
    expect(persistedArg).toMatchObject({
      flagKey: "persistedFlag",
      action: "create",
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
    });
    expect(persistedArg.next.metadata).toEqual({ secret: "[REDACTED]" });

    const trail = service.listAuditTrail("persistedFlag");
    expect(trail).toHaveLength(1);
    expect(trail[0].id).toBe("persisted-audit-1");
    expect(trail[0].flagKey).toBe(created.key);
  });

  it("discovers the FeatureFlagAudit repository through Repository.forModel when available", async () => {
    const { service } = await initializedService();
    const discoveredAuditRepository = {
      create: jest.fn(async (model: any) => ({
        ...model,
        id: "for-model-audit-1",
      })),
    };
    const forModelSpy = jest
      .spyOn(Repository, "forModel")
      .mockImplementation(((model: any) => {
        if (model === FeatureFlagAudit) return discoveredAuditRepository;
        throw new Error(`unexpected model ${String(model)}`);
      }) as any);

    const created = await service.create(
      new FeatureFlag({ key: "forModelFlag", enabled: true }),
      userContext("user", "alice")
    );

    expect(created.key).toBe("forModelFlag");
    expect(forModelSpy).toHaveBeenCalledWith(FeatureFlagAudit);
    expect(discoveredAuditRepository.create).toHaveBeenCalledTimes(1);
    expect(service.listAuditTrail("forModelFlag")[0].id).toBe(
      "for-model-audit-1"
    );
    forModelSpy.mockRestore();
  });

  it("keeps the flag write and in-memory audit when audit persistence fails", async () => {
    const { service, repository } = await initializedService();
    const auditRepository = {
      create: jest.fn(async () => {
        throw new Error("audit store offline");
      }),
    };
    (service as any).auditRepository = auditRepository;

    const created = await service.create(
      new FeatureFlag({ key: "tolerantFlag", enabled: true }),
      userContext("user", "alice")
    );

    expect(created.key).toBe("tolerantFlag");
    expect(repository.calls.create).toHaveLength(1);
    expect(auditRepository.create).toHaveBeenCalledTimes(1);
    expect(service.listAuditTrail("tolerantFlag")).toHaveLength(1);
    expect(service.listAuditTrail("tolerantFlag")[0]).toMatchObject({
      action: "create",
      actor: "alice",
    });
  });

  it("filters listAuditTrail by normalized flag key and returns cloned entries", async () => {
    const { service } = await initializedService();
    await service.create(
      new FeatureFlag({
        key: "flagOne",
        enabled: true,
        metadata: { safe: "v1" },
      }),
      userContext("user", "alice")
    );
    await service.create(
      new FeatureFlag({ key: "flagTwo", enabled: true }),
      userContext("user", "bob")
    );

    expect(service.listAuditTrail("flagOne")).toHaveLength(1);
    expect(service.listAuditTrail("flag-one")).toHaveLength(1);
    expect(service.listAuditTrail("flagTwo")[0].actor).toBe("bob");
    expect(service.listAuditTrail("missing")).toEqual([]);
    expect(service.listAuditTrail()).toHaveLength(2);

    const first = service.listAuditTrail("flagOne")[0];
    const second = service.listAuditTrail("flagOne")[0];
    expect(first).not.toBe(second);
    first.flagKey = "mutated";
    first.actor = "mutated-actor";
    expect(service.listAuditTrail("flagOne")[0]).toMatchObject({
      flagKey: "flagOne",
      actor: "alice",
    });
    const snapshot = service.listAuditTrail("flagOne")[0];
    (snapshot.next as any).key = "mutated-next";
    expect(service.listAuditTrail("flagOne")[0].next).toMatchObject({
      key: "flagOne",
    });

    expect(
      resolveFeatureFlagActor(
        new Context().accumulate({ principalId: "principal-9" } as any)
      )
    ).toBe("principal-9");
    expect(
      buildFeatureFlagAuditEntry({
        action: "update",
        previous: { key: "flagOne", enabled: true },
        next: { key: "flagOne", enabled: false },
        actor: "alice",
      })
    ).toMatchObject({
      flagKey: "flagOne",
      action: "update",
      actor: "alice",
      enabled: false,
      changes: { enabled: { from: true, to: false } },
    });
  });

  it("exposes the FeatureFlagAudit table metadata and default fields", () => {
    expect(Metadata.get(FeatureFlagAudit, PersistenceKeys.TABLE)).toBe(
      "feature_flag_audits"
    );
    const audit = new FeatureFlagAudit({
      flagKey: "flagOne",
      action: "create",
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
    });
    expect(audit).toMatchObject({
      flagKey: "flagOne",
      action: "create",
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
    });
  });
});

describe("FeatureFlag metrics and telemetry", () => {
  beforeEach(() => {
    featureFlagMetrics.reset();
  });

  afterEach(() => {
    featureFlagMetrics.reset();
    FeatureFlagRuntime.reset();
    jest.restoreAllMocks();
  });

  it("records engine evaluations with whitelisted labels, reason, error code and latency", async () => {
    const engine = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({
        alpha: true,
        beta: false,
        label: "hello",
      }),
      keys: ["alpha", "beta", "label"],
      domain: "billing",
    });
    await engine.initialize();
    featureFlagMetrics.reset();

    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanDetails("missing", false)).toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    expect(engine.getStringValue("label", "")).toBe("hello");

    const snapshot = featureFlagMetrics.snapshot();
    expect(snapshot.evaluations.total).toBe(3);
    expect(snapshot.evaluations.errors).toBe(1);
    expect(snapshot.evaluations.errorRate).toBeCloseTo(1 / 3, 6);
    expect(snapshot.evaluations.byFlag).toMatchObject({
      alpha: { total: 1, errors: 0 },
      missing: { total: 1, errors: 1 },
      label: { total: 1, errors: 0 },
    });
    expect(snapshot.evaluations.byReason).toMatchObject({
      STATIC: 2,
      ERROR: 1,
    });
    expect(snapshot.evaluations.byErrorCode).toEqual({
      FLAG_NOT_FOUND: 1,
    });
    expect(snapshot.evaluations.byProvider).toEqual({
      "decaf-in-memory": 3,
    });
    expect(snapshot.evaluations.latencyMs.count).toBe(3);
    expect(snapshot.evaluations.latencyMs.avg).toBeGreaterThanOrEqual(0);
    expect(snapshot.evaluations.latencyMs.max).toBeGreaterThanOrEqual(
      snapshot.evaluations.latencyMs.min
    );
    expect(snapshot.recent).toHaveLength(3);
    expect(snapshot.recent[0]).toMatchObject({
      kind: "evaluation",
      flagKey: "alpha",
      reason: "STATIC",
      provider: "decaf-in-memory",
      domain: "billing",
      source: "engine",
    });
    expect(typeof (snapshot.recent[0] as any).latencyMs).toBe("number");
    expect(snapshot.updatedAt).toBeGreaterThan(0);
  });

  it("instruments a FeatureFlagClient for value/details/error paths without changing results or leaking context", () => {
    const sensitiveContext = {
      targetingKey: "user-123",
      email: "user@example.com",
      token: "secret-token",
    };
    const detailsResult = {
      flagKey: "wrapped.flag",
      value: true,
      variant: "on",
      reason: "STATIC" as const,
    };
    const stringDetailsResult = {
      flagKey: "wrapped.label",
      value: "hello",
      reason: "TARGETING_MATCH" as const,
    };
    const calls: any[][] = [];
    const client: any = {
      metadata: { name: "wrapped-provider", domain: "wrapped-domain" },
      getBooleanDetails: jest.fn((key: string, _d: boolean, ctx: unknown) => {
        calls.push([key, ctx]);
        return detailsResult;
      }),
      getBooleanValue: jest.fn(() => false),
      getStringDetails: jest.fn(() => stringDetailsResult),
      getStringValue: jest.fn(() => "ignored"),
      getNumberValue: jest.fn(() => {
        throw new Error("number provider exploded");
      }),
    };
    const wrapped = instrumentFeatureFlagClient(client);

    expect(wrapped.getBooleanValue("wrapped.flag", false, sensitiveContext as any)).toBe(
      true
    );
    expect(calls[0]).toEqual(["wrapped.flag", sensitiveContext]);
    const details = wrapped.getStringDetails("wrapped.label", "fallback");
    expect(details).toBe(stringDetailsResult);
    expect(() => wrapped.getNumberValue("wrapped.number", 0)).toThrow(
      "number provider exploded"
    );

    const snapshot = featureFlagMetrics.snapshot();
    expect(snapshot.evaluations.total).toBe(3);
    expect(snapshot.evaluations.errors).toBe(1);
    expect(snapshot.evaluations.byFlag).toMatchObject({
      "wrapped.flag": { total: 1, errors: 0 },
      "wrapped.label": { total: 1, errors: 0 },
      "wrapped.number": { total: 1, errors: 1 },
    });
    expect(snapshot.evaluations.byReason).toMatchObject({
      STATIC: 1,
      TARGETING_MATCH: 1,
      ERROR: 1,
    });
    expect(snapshot.evaluations.byErrorCode).toEqual({ GENERAL: 1 });
    expect(snapshot.evaluations.byVariant).toEqual({ on: 1 });
    expect(snapshot.evaluations.byProvider).toEqual({ "wrapped-provider": 3 });
    expect(snapshot.evaluations.byFlag["wrapped.flag"]).toBeDefined();
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("user-123");
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain("secret-token");
    const evaluationEvent = snapshot.recent[0] as any;
    expect(Object.keys(evaluationEvent).sort()).toEqual([
      "domain",
      "errorCode",
      "evaluatedAt",
      "flagKey",
      "kind",
      "latencyMs",
      "provider",
      "reason",
      "source",
      "variant",
    ]);
  });

  it("instruments details methods directly and supports provider/domain/source/metrics overrides", () => {
    const customMetrics = new FeatureFlagMetrics();
    const client: any = {
      metadata: { name: "metadata-provider", domain: "metadata-domain" },
      getObjectDetails: jest.fn(() => ({
        flagKey: "obj.flag",
        value: { enabled: true },
        reason: "STATIC",
      })),
      getObjectValue: jest.fn(() => ({ stale: true })),
    };
    const wrapped = instrumentFeatureFlagClient(client, {
      metrics: customMetrics,
      provider: "override-provider",
      domain: "override-domain",
      source: "custom-client",
    });

    const details = wrapped.getObjectDetails("obj.flag", {});
    expect(details.value).toEqual({ enabled: true });
    expect(wrapped.getObjectValue("obj.flag", {})).toEqual({ enabled: true });
    expect(client.getObjectValue).not.toHaveBeenCalled();
    expect(featureFlagMetrics.snapshot().evaluations.total).toBe(0);

    const snapshot = customMetrics.snapshot();
    expect(snapshot.evaluations.total).toBe(2);
    expect(snapshot.evaluations.byProvider).toEqual({ "override-provider": 2 });
    expect(snapshot.recent[0]).toMatchObject({
      provider: "override-provider",
      domain: "override-domain",
      source: "custom-client",
      reason: "STATIC",
    });
  });

  it("records route-gate denial metrics for both Nest and Express evaluators across denied, missing, throwing and unavailable paths", () => {
    const frameworks = [
      { name: "nest", create: createNestRouteGateEvaluator },
      { name: "express", create: createExpressRouteGateEvaluator },
    ];
    const gate = (keys: string[], overrides: Record<string, unknown> = {}) =>
      ({
        keys,
        match: "any",
        phase: "request",
        hideAs: 404,
        source: "controller",
        ...overrides,
      }) as any;
    const context = () => ({ phase: "request" }) as any;

    for (const framework of frameworks) {
      featureFlagMetrics.reset();
      const client = {
        metadata: { name: "gate-provider" },
        getBooleanValue: (key: string, defaultValue = false) =>
          key === "gate.allowed" ? true : defaultValue,
      };
      const evaluator = framework.create(client);

      expect(evaluator(gate(["gate.denied"]), context())).toBe(false);
      expect(
        evaluator(
          gate(["gate.denied", "gate.allowed"], { match: "all" }),
          context()
        )
      ).toBe(false);
      expect(
        evaluator(gate(["gate.forbidden"], { hideAs: 403 }), context())
      ).toBe(false);

      const detailsEvaluator = framework.create({
        getBooleanValue: () => false,
        getBooleanDetails: () => ({
          value: false,
          reason: "ERROR",
          errorCode: "FLAG_NOT_FOUND",
        }),
      } as any);
      expect(detailsEvaluator(gate(["gate.missingFlag"]), context())).toBe(
        false
      );

      const throwingEvaluator = framework.create({
        metadata: { name: "throwing-provider" },
        getBooleanValue: () => {
          throw new Error("boom");
        },
      } as any);
      expect(throwingEvaluator(gate(["gate.throwing"]), context())).toBe(false);

      const unavailableEvaluator = framework.create(() => undefined as any);
      expect(unavailableEvaluator(gate(["gate.missing"]), context())).toBe(
        false
      );

      const snapshot = featureFlagMetrics.snapshot();
      expect(snapshot.routeGate.denials).toBe(6);
      expect(snapshot.routeGate.byReason).toMatchObject({
        disabled: 3,
        ERROR: 1,
        error: 1,
        unavailable: 1,
      });
      expect(snapshot.routeGate.byReason.disabled).toBe(3);
      expect(snapshot.routeGate.byStatus).toEqual({
        "403": 1,
        "404": 5,
      });
      expect(snapshot.routeGate.byKey).toMatchObject({
        "gate.denied": 2,
        "gate.allowed": 1,
        "gate.forbidden": 1,
        "gate.missingFlag": 1,
        "gate.throwing": 1,
        "gate.missing": 1,
      });
      expect(
        snapshot.recent.some(
          (event: any) =>
            event.kind === "route-gate-denial" &&
            event.errorCode === "FLAG_NOT_FOUND"
        )
      ).toBe(true);
      expect(snapshot.routeGate.byProvider).toMatchObject({
        "gate-provider": 3,
        "throwing-provider": 1,
        unknown: 2,
      });
      expect(snapshot.recent.some((event) => event.kind === "route-gate-denial")).toBe(
        true
      );
      const denial = snapshot.recent.find(
        (event) => event.kind === "route-gate-denial"
      ) as any;
      expect(denial.framework).toBe(framework.name);
      expect(denial.status).toBe(404);
      expect(denial.match).toBe("any");
      expect(Array.isArray(denial.keys)).toBe(true);
      expect(typeof denial.latencyMs).toBe("number");
      expect(denial.deniedAt).toBeGreaterThan(0);
    }
  });

  it("isolates throwing sinks, supports unsubscribe, and emits both event kinds", () => {
    const goodEvaluation = jest.fn();
    const goodDenial = jest.fn();
    const badEvaluation = jest.fn(() => {
      throw new Error("sink failure");
    });
    const unsubscribeBad = featureFlagMetrics.registerSink({
      onEvaluation: badEvaluation,
    });
    const unsubscribeGood = featureFlagMetrics.registerSink({
      onEvaluation: goodEvaluation,
      onRouteGateDenial: goodDenial,
    });

    expect(() =>
      featureFlagMetrics.recordEvaluation({
        flagKey: "sink.flag",
        reason: "STATIC",
        provider: "sink-provider",
        latencyMs: 1.5,
      })
    ).not.toThrow();
    expect(() =>
      featureFlagMetrics.recordRouteGateDenial({
        keys: ["sink.flag"],
        reason: "disabled",
        status: 404,
        provider: "sink-provider",
        framework: "nest",
        latencyMs: 2,
      })
    ).not.toThrow();

    expect(badEvaluation).toHaveBeenCalledTimes(1);
    expect(goodEvaluation).toHaveBeenCalledWith(
      expect.objectContaining({ flagKey: "sink.flag", reason: "STATIC" })
    );
    expect(goodDenial).toHaveBeenCalledWith(
      expect.objectContaining({
        keys: ["sink.flag"],
        reason: "disabled",
        status: 404,
        framework: "nest",
      })
    );

    unsubscribeBad();
    unsubscribeGood();
    featureFlagMetrics.recordEvaluation({ flagKey: "after.unsubscribe" });
    featureFlagMetrics.recordRouteGateDenial({
      keys: ["after.unsubscribe"],
      reason: "disabled",
    });
    expect(badEvaluation).toHaveBeenCalledTimes(1);
    expect(goodEvaluation).toHaveBeenCalledTimes(1);
    expect(goodDenial).toHaveBeenCalledTimes(1);
  });

  it("renders Prometheus text, bounds/sanitizes labels and resets all state", () => {
    const metrics = new FeatureFlagMetrics(2);
    metrics.recordEvaluation({
      flagKey: 'flag"quoted',
      variant: "on",
      reason: "STATIC",
      provider: "prov\\ider",
      latencyMs: 3,
    });
    metrics.recordEvaluation({
      flagKey: "x".repeat(300),
      reason: "ERROR",
      errorCode: "GENERAL",
      provider: "prov",
      latencyMs: 5,
    });
    metrics.recordEvaluation({
      flagKey: "third",
      reason: "STATIC",
      provider: "prov",
      latencyMs: 7,
    });
    metrics.recordRouteGateDenial({
      keys: ["gate.flag"],
      reason: "disabled",
      status: 404,
      provider: "prov",
      framework: "express",
      latencyMs: 1,
    });

    const snapshot = metrics.snapshot();
    expect(snapshot.recent).toHaveLength(2);
    expect((snapshot.recent[0] as any).flagKey).toBe("third");
    expect((snapshot.recent[0] as any).flagKey.length).toBeLessThanOrEqual(160);
    expect(snapshot.evaluations.byFlag["x".repeat(160)]).toEqual({
      total: 1,
      errors: 1,
    });
    expect(snapshot.evaluations.byProvider).toEqual({
      "prov\\ider": 1,
      prov: 2,
    });

    const prometheus = metrics.renderPrometheus();
    expect(prometheus).toContain("# HELP feature_flag_evaluations_total");
    expect(prometheus).toContain("# TYPE feature_flag_evaluations_total counter");
    expect(prometheus).toContain("feature_flag_evaluations_total 3");
    expect(prometheus).toContain("feature_flag_evaluation_errors_total 1");
    expect(prometheus).toContain(
      'feature_flag_evaluations_by_flag_total{flag_key="flag\\"quoted"} 1'
    );
    expect(prometheus).toContain(
      'feature_flag_evaluations_by_provider_total{provider="prov\\\\ider"} 1'
    );
    expect(prometheus).toContain("feature_flag_evaluation_latency_ms_count 3");
    expect(prometheus).toContain("feature_flag_evaluation_latency_ms_sum 15");
    expect(prometheus).toContain("feature_flag_evaluation_latency_ms_max 7");
    expect(prometheus).toContain(
      "feature_flag_route_gate_denials_total 1"
    );
    expect(prometheus).toContain(
      'feature_flag_route_gate_denials_by_status_total{status="404"} 1'
    );
    expect(prometheus).toContain(
      'feature_flag_route_gate_denials_by_key_total{flag_key="gate.flag"} 1'
    );

    metrics.reset();
    const reset = metrics.snapshot();
    expect(reset).toMatchObject({
      evaluations: {
        total: 0,
        errors: 0,
        errorRate: 0,
        byFlag: {},
        byReason: {},
        byErrorCode: {},
        byProvider: {},
        byVariant: {},
        latencyMs: { count: 0, sum: 0, avg: 0, min: 0, max: 0 },
      },
      routeGate: {
        denials: 0,
        byReason: {},
        byStatus: {},
        byProvider: {},
        byKey: {},
      },
      recent: [],
      updatedAt: 0,
    });
  });

  it("serves JSON and Prometheus metrics through the framework-agnostic handler", () => {
    featureFlagMetrics.recordEvaluation({
      flagKey: "handler.flag",
      reason: "STATIC",
      provider: "handler-provider",
      latencyMs: 1,
    });

    const jsonHandler = createFeatureFlagMetricsHandler();
    expect(jsonHandler()).toMatchObject({
      evaluations: { total: 1 },
      routeGate: { denials: 0 },
    });

    const expressRes: any = {
      status: jest.fn(),
      json: jest.fn(),
      send: jest.fn(),
      code: undefined,
    };
    expressRes.status.mockImplementation((code: number) => {
      expressRes.code = code;
      return expressRes;
    });
    jsonHandler({ headers: {} }, expressRes);
    expect(expressRes.code).toBe(200);
    expect(expressRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        evaluations: expect.objectContaining({ total: 1 }),
      })
    );

    const nodeRes: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      },
      end: jest.fn(),
    };
    const prometheusHandler = createFeatureFlagMetricsHandler({
      format: "prometheus",
    });
    prometheusHandler({ headers: {} }, nodeRes);
    expect(nodeRes.statusCode).toBe(200);
    expect(nodeRes.headers["content-type"]).toBe(
      "text/plain; version=0.0.4; charset=utf-8"
    );
    expect(nodeRes.end).toHaveBeenCalledWith(
      expect.stringContaining("feature_flag_evaluations_total 1")
    );

    const acceptRes: any = {
      status: jest.fn(),
      send: jest.fn(),
    };
    acceptRes.status.mockImplementation((code: number) => {
      acceptRes.code = code;
      return acceptRes;
    });
    jsonHandler({ headers: { accept: "text/plain" } }, acceptRes);
    expect(acceptRes.code).toBe(200);
    expect(acceptRes.send).toHaveBeenCalledWith(
      expect.stringContaining("feature_flag_evaluations_total 1")
    );
  });
});

describe("FeatureFlag health and readiness", () => {
  afterEach(() => {
    FeatureFlagRuntime.reset();
    setNestRouteGateEvaluator(undefined);
    setExpressRouteGateEvaluator(undefined);
    jest.restoreAllMocks();
  });

  function client(
    status: string = "READY",
    metadata: Record<string, unknown> = { name: "readiness-provider" }
  ): any {
    return {
      metadata,
      providerStatus: status,
      getBooleanValue: () => true,
    };
  }

  it("reports provider health from an explicit client and captures runtime errors with sanitized/truncated messages", () => {
    expect(
      getFeatureFlagProviderHealth(
        client("READY", { name: "explicit-provider", domain: "ops" })
      )
    ).toEqual({
      status: "READY",
      domain: "ops",
      provider: "explicit-provider",
    });
    expect(getFeatureFlagProviderHealth(client("NOT_READY"))).toMatchObject({
      status: "NOT_READY",
    });
    expect(
      getFeatureFlagProviderHealth({
        metadata: { name: "uninitialized" },
        getBooleanValue: () => false,
      } as any)
    ).toMatchObject({
      status: "UNKNOWN",
      provider: "uninitialized",
    });

    FeatureFlagRuntime.reset();
    expect(getFeatureFlagProviderHealth()).toMatchObject({
      status: "READY",
      domain: "default",
    });

    jest.spyOn(FeatureFlagRuntime, "client").mockImplementation(() => {
      throw new Error(
        `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
      );
    });
    const health = getFeatureFlagProviderHealth();
    expect(health.status).toBe("ERROR");
    expect(health.error).toContain("//[REDACTED]@flags.example.com");
    expect(health.error).toContain("token=[REDACTED]");
    expect(health.error).toContain("secret=[REDACTED]");
    expect(health.error).toContain("other=ok");
    expect(health.error).not.toContain("user:pass");
    expect(health.error).not.toContain("abc");
    expect(health.error).not.toContain("xyz");
    expect(health.error!.length).toBeLessThanOrEqual(240);
  });

  it("computes readiness from provider, route-gate and service status (Nest and Express status getters)", async () => {
    FeatureFlagRuntime.useClient(client("READY", { name: "ready-provider" }));

    const nestStatus = getFeatureFlagNestStatus();
    expect(nestStatus.routeGate.installed).toBe(false);
    expect(
      getFeatureFlagReadiness({ routeGate: getFeatureFlagNestStatus })
    ).toMatchObject({
      ready: false,
      status: "not_ready",
      routeGate: {
        ready: false,
        routeGate: {
          framework: "nest",
          installed: false,
        },
      },
    });

    await installFeatureFlagNestRouteGateEvaluator();
    const nestReady = getFeatureFlagReadiness({
      routeGate: getFeatureFlagNestStatus,
      framework: "nest",
    });
    expect(nestReady).toMatchObject({
      ready: true,
      status: "ready",
      provider: { status: "READY", provider: "ready-provider" },
      routeGate: {
        ready: true,
        routeGate: { framework: "nest", installed: true },
      },
    });
    expect(typeof nestReady.checkedAt).toBe("number");

    await installFeatureFlagExpressRouteGateEvaluator();
    const expressReady = getFeatureFlagReadiness({
      routeGate: getFeatureFlagExpressStatus,
    });
    expect(expressReady).toMatchObject({
      ready: true,
      status: "ready",
      routeGate: {
        ready: true,
        routeGate: { framework: "express", installed: true },
      },
    });

    expect(
      getFeatureFlagReadiness({
        client: client("ERROR", { name: "broken-provider" }),
        routeGate: getFeatureFlagExpressStatus,
      })
    ).toMatchObject({
      ready: false,
      status: "not_ready",
      provider: { status: "ERROR", provider: "broken-provider" },
    });

    expect(
      getFeatureFlagReadiness({
        routeGate: () => {
          throw new Error("route gate status failed token=secret-value");
        },
        framework: "nest",
      })
    ).toMatchObject({
      ready: false,
      status: "not_ready",
      routeGate: {
        framework: "nest",
        installed: false,
        ready: false,
        error: "route gate status failed token=[REDACTED]",
      },
    });

    expect(
      getFeatureFlagReadiness({
        routeGate: { ready: false, installed: true },
        framework: "custom",
      })
    ).toMatchObject({
      ready: false,
      routeGate: { framework: "custom", ready: false, installed: true },
    });
  });

  it("consumes FeatureFlagService status/ttl/polling/lastRefreshedAt and defaults to the lazy environment runtime", async () => {
    FeatureFlagRuntime.reset();
    const defaultReadiness = getFeatureFlagReadiness();
    expect(defaultReadiness).toMatchObject({
      ready: true,
      status: "ready",
      provider: { status: "READY", domain: "default" },
    });
    expect(defaultReadiness.routeGate).toBeUndefined();
    expect(defaultReadiness.service).toBeUndefined();

    const repository = createFeatureRepository([]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader(),
      repository: repository as any,
      cacheTtlMs: 12_345,
    });
    expect(service.providerStatus).toBe("READY");
    expect(service.lastRefreshedAt).toBeGreaterThan(0);

    const ready = getFeatureFlagReadiness({ service });
    expect(ready).toMatchObject({
      ready: true,
      status: "ready",
      service: {
        status: "READY",
        ready: true,
        ttlMs: 12_345,
        polling: false,
      },
    });
    expect(ready.service?.lastRefreshedAt).toBe(service.lastRefreshedAt);

    const notReady = getFeatureFlagReadiness({
      service: {
        providerStatus: "ERROR",
        ttl: 60_000,
        polling: true,
        lastRefreshedAt: 99,
      },
    });
    expect(notReady).toMatchObject({
      ready: false,
      status: "not_ready",
      service: {
        status: "ERROR",
        ready: false,
        ttlMs: 60_000,
        polling: true,
        lastRefreshedAt: 99,
      },
    });
  });

  it("handles readiness requests with Express-style and Node-style responses, 200 when ready and 503 when not ready", () => {
    const readyHandler = createFeatureFlagReadinessHandler({
      client: client("READY", { name: "ready" }),
    });
    expect(readyHandler()).toMatchObject({
      ready: true,
      status: "ready",
      provider: { status: "READY", provider: "ready" },
    });

    const expressReady: any = {
      status: jest.fn(),
      json: jest.fn(),
    };
    expressReady.status.mockImplementation((code: number) => {
      expressReady.code = code;
      return expressReady;
    });
    readyHandler({}, expressReady);
    expect(expressReady.code).toBe(200);
    expect(expressReady.json).toHaveBeenCalledWith(
      expect.objectContaining({ ready: true, status: "ready" })
    );

    const notReadyHandler = createFeatureFlagReadinessHandler({
      client: client("ERROR", { name: "broken" }),
    });
    const expressNotReady: any = {
      status: jest.fn(),
      json: jest.fn(),
    };
    expressNotReady.status.mockImplementation((code: number) => {
      expressNotReady.code = code;
      return expressNotReady;
    });
    notReadyHandler({}, expressNotReady);
    expect(expressNotReady.code).toBe(503);
    expect(expressNotReady.json).toHaveBeenCalledWith(
      expect.objectContaining({ ready: false, status: "not_ready" })
    );

    const nodeReady: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      },
      end: jest.fn(),
    };
    readyHandler({}, nodeReady);
    expect(nodeReady.statusCode).toBe(200);
    expect(nodeReady.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(nodeReady.end.mock.calls[0][0])).toMatchObject({
      ready: true,
      status: "ready",
    });

    const nodeNotReady: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      },
      end: jest.fn(),
    };
    notReadyHandler({}, nodeNotReady);
    expect(nodeNotReady.statusCode).toBe(503);
    expect(nodeNotReady.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(nodeNotReady.end.mock.calls[0][0])).toMatchObject({
      ready: false,
      status: "not_ready",
    });
  });
});
