import "reflect-metadata";
import { createRequire } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { jest } from "@jest/globals";
import { Context, Repository } from "@decaf-ts/core";
import { RamAdapter } from "@decaf-ts/core/ram";
import { Model } from "@decaf-ts/decorator-validation";
import {
  Controller,
  Get,
  UseGuards,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  FeatureFlagRouteGuard,
  setRouteGateEvaluator as setNestRouteGateEvaluator,
} from "@decaf-ts/for-nest";
import {
  routeGateMiddleware,
  setRouteGateEvaluator as setExpressRouteGateEvaluator,
} from "@decaf-ts/for-express";
import {
  createFeatureFlagMetricsHandler,
  createFeatureFlagReadinessHandler,
  EnvironmentFeatureFlagReader,
  FeatureFlag,
  FeatureFlagAudit,
  featureFlagMetrics,
  FeatureFlagRuntime,
  FeatureFlagService,
} from "../../src/feature-flags";
import {
  FeatureFlagModule,
  installFeatureFlagNestRouteGateEvaluator,
} from "../../src/feature-flags/nest";
import { installFeatureFlagExpressRouteGateEvaluator } from "../../src/feature-flags/express";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

async function loadForNestRouteGates(): Promise<any> {
  const entry = import.meta.resolve("@decaf-ts/for-nest");
  let packageRoot = path.dirname(fileURLToPath(entry));
  while (!existsSync(path.join(packageRoot, "package.json"))) {
    const parent = path.dirname(packageRoot);
    if (parent === packageRoot) {
      throw new Error("Unable to resolve the @decaf-ts/for-nest package root");
    }
    packageRoot = parent;
  }
  const requireFromForNest = createRequire(
    path.join(packageRoot, "package.json")
  );
  const cjsPath = requireFromForNest.resolve("@decaf-ts/for-http/server");
  const esmPath = cjsPath
    .replace(/\/lib\/cjs\//, "/lib/esm/")
    .replace(/\.cjs$/, ".js");
  const resolvedPath = existsSync(esmPath) ? esmPath : cjsPath;
  return import(pathToFileURL(realpathSync(resolvedPath)).href);
}

function flagClient(
  flags: Record<string, boolean>,
  options: {
    status?: string;
    domain?: string;
    name?: string;
  } = {}
): any {
  return {
    metadata: {
      domain: options.domain ?? "ops-integration",
      name: options.name,
    },
    providerStatus: options.status ?? "READY",
    getBooleanValue: (key: string, defaultValue = false) =>
      key in flags ? flags[key] : defaultValue,
  };
}

function gate(
  keys: string[],
  overrides: Record<string, unknown> = {}
): any {
  return {
    keys,
    match: "any",
    phase: "request",
    hideAs: 404,
    source: "controller",
    ...overrides,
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

const forNestRouteGates = await loadForNestRouteGates();

@Controller("ops-flags")
class OpsFlagsController {
  @Get("denied")
  @UseGuards(FeatureFlagRouteGuard)
  denied() {
    return { ok: true, route: "denied" };
  }

  @Get("forbidden")
  @UseGuards(FeatureFlagRouteGuard)
  forbidden() {
    return { ok: true, route: "forbidden" };
  }
}

forNestRouteGates.appendRouteGate(
  OpsFlagsController,
  gate(["ops.flag.denied"]),
  "denied"
);
forNestRouteGates.appendRouteGate(
  OpsFlagsController,
  gate(["ops.flag.forbidden"], { hideAs: 403 }),
  "forbidden"
);

describe("integrations feature-flags operational hardening real-HTTP integration", () => {
  const metricsApp = express();
  metricsApp.get(
    "/metrics/feature-flags",
    createFeatureFlagMetricsHandler() as any
  );
  metricsApp.get(
    "/metrics/feature-flags/prometheus",
    createFeatureFlagMetricsHandler({ format: "prometheus" }) as any
  );
  metricsApp.get(
    "/health/feature-flags",
    createFeatureFlagReadinessHandler() as any
  );

  afterEach(() => {
    FeatureFlagRuntime.reset();
    featureFlagMetrics.reset();
    setNestRouteGateEvaluator(undefined);
    setExpressRouteGateEvaluator(undefined);
    jest.restoreAllMocks();
  });

  testExpressRouteGateMetrics();
  testNestRouteGateMetrics();
  testMetricsAndReadinessHttp();

  function testExpressRouteGateMetrics() {
    describe("Express route-gate denials are recorded in featureFlagMetrics", () => {
      const app = express();
      app.use(express.json());
      app.get(
        "/ops-flags/denied",
        routeGateMiddleware(
          [
            {
              keys: ["ops.flag.denied"],
              match: "any",
              phase: "request",
              hideAs: 404,
              source: "controller",
            },
          ],
          {
            route: {
              method: "GET",
              path: "/ops-flags/denied",
              operation: "denied",
            },
          }
        ),
        (_req, res) => res.json({ ok: true, route: "denied" })
      );
      app.get(
        "/ops-flags/forbidden",
        routeGateMiddleware(
          [
            {
              keys: ["ops.flag.forbidden"],
              match: "any",
              phase: "request",
              hideAs: 403,
              source: "controller",
            },
          ],
          {
            route: {
              method: "GET",
              path: "/ops-flags/forbidden",
              operation: "forbidden",
            },
          }
        ),
        (_req, res) => res.json({ ok: true, route: "forbidden" })
      );

      beforeEach(async () => {
        FeatureFlagRuntime.reset();
        featureFlagMetrics.reset();
        setExpressRouteGateEvaluator(undefined);
        await installFeatureFlagExpressRouteGateEvaluator();
      });

      it("records denied and hideAs responses through real HTTP", async () => {
        FeatureFlagRuntime.useClient(
          flagClient(
            { "ops.flag.denied": false, "ops.flag.forbidden": false },
            { name: "express-ops-provider", domain: "ops" }
          )
        );

        await request(app).get("/ops-flags/denied").expect(404);
        let snapshot = featureFlagMetrics.snapshot();
        expect(snapshot.routeGate.denials).toBe(1);
        expect(snapshot.routeGate.byKey).toEqual({ "ops.flag.denied": 1 });
        expect(snapshot.routeGate.byStatus).toEqual({ "404": 1 });
        expect(snapshot.routeGate.byProvider).toEqual({
          "express-ops-provider": 1,
        });
        expect(snapshot.recent).toHaveLength(1);
        expect(snapshot.recent[0]).toMatchObject({
          kind: "route-gate-denial",
          keys: ["ops.flag.denied"],
          match: "any",
          reason: "disabled",
          status: 404,
          provider: "express-ops-provider",
          framework: "express",
        });

        await request(app).get("/ops-flags/forbidden").expect(403);
        snapshot = featureFlagMetrics.snapshot();
        expect(snapshot.routeGate.denials).toBe(2);
        expect(snapshot.routeGate.byStatus).toEqual({
          "403": 1,
          "404": 1,
        });
        expect(snapshot.routeGate.byKey).toEqual({
          "ops.flag.denied": 1,
          "ops.flag.forbidden": 1,
        });

        FeatureFlagRuntime.useClient(
          flagClient(
            { "ops.flag.denied": true, "ops.flag.forbidden": true },
            { name: "express-ops-provider", domain: "ops" }
          )
        );
        await request(app).get("/ops-flags/denied").expect(200);
        await request(app).get("/ops-flags/forbidden").expect(200);
        expect(featureFlagMetrics.snapshot().routeGate.denials).toBe(2);
      });
    });
  }

  function testNestRouteGateMetrics() {
    describe("Nest route-gate denials are recorded in featureFlagMetrics", () => {
      let app: INestApplication;

      beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({
          imports: [FeatureFlagModule.forRoot()],
          controllers: [OpsFlagsController],
        }).compile();
        app = moduleRef.createNestApplication();
        app.use(express.json());
        await app.init();
      });

      afterAll(async () => {
        if (app) await app.close();
        FeatureFlagRuntime.reset();
        setNestRouteGateEvaluator(undefined);
      });

      beforeEach(async () => {
        FeatureFlagRuntime.reset();
        featureFlagMetrics.reset();
        setNestRouteGateEvaluator(undefined);
        await installFeatureFlagNestRouteGateEvaluator();
      });

      it("records denied and hideAs responses through real HTTP", async () => {
        FeatureFlagRuntime.useClient(
          flagClient(
            { "ops.flag.denied": false, "ops.flag.forbidden": false },
            { name: "nest-ops-provider", domain: "ops" }
          )
        );

        await request(app.getHttpServer()).get("/ops-flags/denied").expect(404);
        let snapshot = featureFlagMetrics.snapshot();
        expect(snapshot.routeGate.denials).toBe(1);
        expect(snapshot.routeGate.byKey).toEqual({ "ops.flag.denied": 1 });
        expect(snapshot.routeGate.byStatus).toEqual({ "404": 1 });
        expect(snapshot.routeGate.byProvider).toEqual({
          "nest-ops-provider": 1,
        });
        expect(snapshot.recent[0]).toMatchObject({
          kind: "route-gate-denial",
          keys: ["ops.flag.denied"],
          match: "any",
          reason: "disabled",
          status: 404,
          provider: "nest-ops-provider",
          framework: "nest",
        });

        await request(app.getHttpServer())
          .get("/ops-flags/forbidden")
          .expect(403);
        snapshot = featureFlagMetrics.snapshot();
        expect(snapshot.routeGate.denials).toBe(2);
        expect(snapshot.routeGate.byStatus).toEqual({
          "403": 1,
          "404": 1,
        });

        FeatureFlagRuntime.useClient(
          flagClient(
            { "ops.flag.denied": true, "ops.flag.forbidden": true },
            { name: "nest-ops-provider", domain: "ops" }
          )
        );
        await request(app.getHttpServer()).get("/ops-flags/denied").expect(200);
        await request(app.getHttpServer())
          .get("/ops-flags/forbidden")
          .expect(200);
        expect(featureFlagMetrics.snapshot().routeGate.denials).toBe(2);
      });
    });
  }

  function testMetricsAndReadinessHttp() {
    describe("metrics and readiness endpoints over HTTP", () => {
      beforeEach(() => {
        featureFlagMetrics.reset();
        featureFlagMetrics.recordEvaluation({
          flagKey: "http.flag",
          reason: "STATIC",
          provider: "http-provider",
          latencyMs: 2,
        });
        featureFlagMetrics.recordRouteGateDenial({
          keys: ["http.flag"],
          reason: "disabled",
          status: 404,
          provider: "http-provider",
          framework: "express",
          latencyMs: 1,
        });
      });

      it("serves metrics as JSON by default", async () => {
        const json = await request(metricsApp)
          .get("/metrics/feature-flags")
          .expect(200);
        expect(json.headers["content-type"]).toContain("application/json");
        expect(json.body).toMatchObject({
          evaluations: {
            total: 1,
            byFlag: { "http.flag": { total: 1, errors: 0 } },
          },
          routeGate: {
            denials: 1,
            byStatus: { "404": 1 },
            byKey: { "http.flag": 1 },
          },
        });
        expect(json.body.recent).toHaveLength(2);
      });

      it("serves Prometheus text on Accept: text/plain and format prometheus", async () => {
        const accepted = await request(metricsApp)
          .get("/metrics/feature-flags")
          .set("Accept", "text/plain")
          .expect(200);
        expect(accepted.headers["content-type"]).toContain("text/plain");
        expect(accepted.text).toContain("feature_flag_evaluations_total 1");
        expect(accepted.text).toContain(
          "feature_flag_route_gate_denials_total 1"
        );

        const prometheus = await request(metricsApp)
          .get("/metrics/feature-flags/prometheus")
          .expect(200);
        expect(prometheus.headers["content-type"]).toContain("text/plain");
        expect(prometheus.text).toContain(
          'feature_flag_evaluations_by_flag_total{flag_key="http.flag"} 1'
        );
      });

      it("serves readiness 200 when the provider is READY and 503 when it is ERROR", async () => {
        FeatureFlagRuntime.reset();
        FeatureFlagRuntime.useClient(
          flagClient(
            { "http.flag": true },
            { name: "ready-http-provider", domain: "ops" }
          )
        );

        const ready = await request(metricsApp)
          .get("/health/feature-flags")
          .expect(200);
        expect(ready.headers["content-type"]).toContain("application/json");
        expect(ready.body).toMatchObject({
          ready: true,
          status: "ready",
          provider: {
            status: "READY",
            provider: "ready-http-provider",
            domain: "ops",
          },
        });
        expect(typeof ready.body.checkedAt).toBe("number");

        FeatureFlagRuntime.useClient(
          flagClient(
            { "http.flag": true },
            { status: "ERROR", name: "broken-http-provider", domain: "ops" }
          )
        );
        const notReady = await request(metricsApp)
          .get("/health/feature-flags")
          .expect(503);
        expect(notReady.body).toMatchObject({
          ready: false,
          status: "not_ready",
          provider: {
            status: "ERROR",
            provider: "broken-http-provider",
          },
        });
      });
    });
  }
});

describe("integrations feature-flags audit persistence over RAM adapter", () => {
  let adapter: RamAdapter;
  let flagRepository: Repository<FeatureFlag, RamAdapter>;
  let auditRepository: Repository<FeatureFlagAudit, RamAdapter>;
  let service: FeatureFlagService;

  beforeAll(async () => {
    adapter = new RamAdapter(undefined, `feature-flags-ops-it-${randomUUID()}`);
    await adapter.initialize();
    flagRepository = new Repository(adapter, FeatureFlag, true);
    auditRepository = new Repository(adapter, FeatureFlagAudit, true);
    service = new FeatureFlagService();
    (service as any).auditRepository = auditRepository;
    await service.initialize({
      reader: new StaticReader(),
      repository: flagRepository as any,
    });
  });

  afterAll(async () => {
    if (adapter) await adapter.shutdown();
  });

  it("records actor, redacted snapshots and diff for create/update/delete and persists them", async () => {
    const created = await service.create(
      new FeatureFlag({
        key: "opsIntegrationFlag",
        enabled: true,
        description: "v1",
        metadata: { token: "secret-token", safe: "initial" },
        config: { rollout: 10 },
      }),
      new Context().accumulate({ user: "alice" } as any)
    );

    expect(created.id).toBeTruthy();
    expect(created.createdBy).toBe("alice");
    expect(created.updatedBy).toBe("alice");

    let trail = service.listAuditTrail("opsIntegrationFlag");
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      flagKey: "opsIntegrationFlag",
      action: "create",
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
    });
    expect(trail[0].next?.metadata).toEqual({
      token: "[REDACTED]",
      safe: "initial",
    });
    expect(trail[0].previous).toBeUndefined();

    const updated = await service.update(
      new FeatureFlag({
        id: created.id,
        key: created.key,
        enabled: false,
        description: "v2",
        metadata: { password: "secret-password", safe: "updated" },
        config: { rollout: 20 },
      }),
      new Context().accumulate({ user: { id: "user-123" } } as any)
    );

    expect(updated.createdBy).toBe("alice");
    expect(updated.updatedBy).toBe("user-123");
    trail = service.listAuditTrail("opsIntegrationFlag");
    expect(trail).toHaveLength(2);
    const updateEntry = trail.find((entry) => entry.action === "update")!;
    expect(updateEntry).toMatchObject({
      flagKey: "opsIntegrationFlag",
      action: "update",
      actor: "user-123",
      enabled: false,
    });
    expect(updateEntry.previous).toMatchObject({
      enabled: true,
      createdBy: "alice",
    });
    expect(updateEntry.next).toMatchObject({
      enabled: false,
      createdBy: "alice",
      updatedBy: "user-123",
      metadata: { password: "[REDACTED]", safe: "updated" },
    });
    expect(updateEntry.changes).toMatchObject({
      enabled: { from: true, to: false },
      description: { from: "v1", to: "v2" },
      config: { from: { rollout: 10 }, to: { rollout: 20 } },
    });

    const deleted = await service.delete(
      created.id,
      new Context().accumulate({ UUID: "uuid-456" } as any)
    );
    expect(deleted.key).toBe("opsIntegrationFlag");
    trail = service.listAuditTrail("opsIntegrationFlag");
    expect(trail).toHaveLength(3);
    const deleteEntry = trail.find((entry) => entry.action === "delete")!;
    expect(deleteEntry).toMatchObject({
      flagKey: "opsIntegrationFlag",
      action: "delete",
      actor: "uuid-456",
    });
    expect(deleteEntry.previous).toMatchObject({
      key: "opsIntegrationFlag",
      enabled: false,
    });
    expect(deleteEntry.next).toBeUndefined();

    const persisted = await auditRepository.select().execute();
    expect(persisted.length).toBeGreaterThanOrEqual(3);
    const actions = persisted.map((row: any) => row.action);
    expect(actions).toEqual(expect.arrayContaining(["create", "update", "delete"]));
    const createRow = persisted.find(
      (row: any) => row.flagKey === "opsIntegrationFlag" && row.action === "create"
    ) as any;
    expect(createRow).toMatchObject({
      actor: "alice",
      enabled: true,
      source: "FeatureFlagService",
    });
    expect(createRow.next?.metadata).toEqual({
      token: "[REDACTED]",
      safe: "initial",
    });
  });
});
