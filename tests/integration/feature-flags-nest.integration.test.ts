import "reflect-metadata";
import { createRequire } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import { jest } from "@jest/globals";
import request from "supertest";
import {
  Controller,
  Get,
  Post,
  UseGuards,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  FeatureFlagRouteGuard,
  getRouteGateEvaluator,
  setRouteGateEvaluator,
} from "@decaf-ts/for-nest";
import { FeatureFlagRuntime } from "../../src/feature-flags/engine/FeatureFlagRuntime";
import {
  FeatureFlagModule,
  getFeatureFlagNestStatus,
  installFeatureFlagNestRouteGateEvaluator,
} from "../../src/feature-flags/nest";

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
      domain: options.domain ?? "nest-integration",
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

const forNestRouteGates = await loadForNestRouteGates();

@Controller("nest-flags")
class NestFlagsController {
  @Get("toggle")
  @UseGuards(FeatureFlagRouteGuard)
  toggle() {
    return { ok: true, route: "toggle" };
  }

  @Get("missing")
  @UseGuards(FeatureFlagRouteGuard)
  missing() {
    return { ok: true, route: "missing" };
  }

  @Get("disabled")
  @UseGuards(FeatureFlagRouteGuard)
  disabled() {
    return { ok: true, route: "disabled" };
  }

  @Get("forbidden")
  @UseGuards(FeatureFlagRouteGuard)
  forbidden() {
    return { ok: true, route: "forbidden" };
  }

  @Get("throwing")
  @UseGuards(FeatureFlagRouteGuard)
  throwing() {
    return { ok: true, route: "throwing" };
  }

  @Get("bootstrap")
  @UseGuards(FeatureFlagRouteGuard)
  bootstrap() {
    return { ok: true, route: "bootstrap" };
  }
}

forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.toggle"]),
  "toggle"
);
forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.missing"]),
  "missing"
);
forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.disabled"]),
  "disabled"
);
forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.forbidden"], { hideAs: 403 }),
  "forbidden"
);
forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.throwing"]),
  "throwing"
);
forNestRouteGates.appendRouteGate(
  NestFlagsController,
  gate(["nest.flag.bootstrap"], { phase: "bootstrap" }),
  "bootstrap"
);

@Controller("nest-class-flags")
@UseGuards(FeatureFlagRouteGuard)
class NestClassGatedController {
  @Get()
  list() {
    return { ok: true, scope: "class" };
  }

  @Post()
  create() {
    return { ok: true, scope: "class" };
  }
}

forNestRouteGates.appendRouteGate(
  NestClassGatedController,
  gate(["nest.flag.class"])
);

describe("integrations feature-flags Nest module real-HTTP integration", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FeatureFlagModule.forRoot()],
      controllers: [NestFlagsController, NestClassGatedController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(express.json());
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
  });

  beforeEach(async () => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
    await installFeatureFlagNestRouteGateEvaluator();
  });

  afterEach(() => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
    jest.restoreAllMocks();
  });

  it("evaluates flags per request and flips 404 to 200 to 404 without restarting", async () => {
    const flags = { "nest.flag.toggle": false };
    FeatureFlagRuntime.useClient(flagClient(flags));

    await request(app.getHttpServer()).get("/nest-flags/toggle").expect(404);

    flags["nest.flag.toggle"] = true;
    const allowed = await request(app.getHttpServer())
      .get("/nest-flags/toggle")
      .expect(200);
    expect(allowed.body).toEqual({ ok: true, route: "toggle" });

    flags["nest.flag.toggle"] = false;
    await request(app.getHttpServer()).get("/nest-flags/toggle").expect(404);
  });

  it("honors FeatureFlagRuntime.useClient applied after the app and evaluator were installed", async () => {
    FeatureFlagRuntime.useClient(flagClient({ "nest.flag.toggle": false }));
    await request(app.getHttpServer()).get("/nest-flags/toggle").expect(404);

    FeatureFlagRuntime.useClient(flagClient({ "nest.flag.toggle": true }));
    await request(app.getHttpServer()).get("/nest-flags/toggle").expect(200);
  });

  it("denies missing/uninitialized and disabled flags with 404", async () => {
    await request(app.getHttpServer()).get("/nest-flags/missing").expect(404);

    FeatureFlagRuntime.useClient(
      flagClient({
        "nest.flag.disabled": false,
        "nest.flag.toggle": true,
      })
    );
    await request(app.getHttpServer()).get("/nest-flags/disabled").expect(404);
    await request(app.getHttpServer()).get("/nest-flags/missing").expect(404);
    await request(app.getHttpServer()).get("/nest-flags/toggle").expect(200);
  });

  it("honors hideAs 403 and logs gate/reason without the request body", async () => {
    const flags = {
      "nest.flag.forbidden": false,
      "nest.flag.class": false,
    };
    FeatureFlagRuntime.useClient(flagClient(flags));
    const warn = jest
      .spyOn((FeatureFlagRouteGuard as any).log, "warn")
      .mockImplementation(() => undefined);

    await request(app.getHttpServer())
      .get("/nest-flags/forbidden")
      .expect(403);
    expect(warn).toHaveBeenCalled();
    const forbiddenLog = warn.mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(forbiddenLog).toContain("route.gate.denied");
    expect(forbiddenLog).toContain("nest.flag.forbidden");
    expect(forbiddenLog).toContain("forbidden");

    warn.mockClear();
    await request(app.getHttpServer())
      .post("/nest-class-flags")
      .send({ secret: "do-not-log" })
      .expect(404);
    expect(warn).toHaveBeenCalled();
    const deniedLog = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(deniedLog).toContain("route.gate.denied");
    expect(deniedLog).toContain("nest.flag.class");
    expect(deniedLog).toContain("not_found");
    expect(deniedLog).not.toContain("do-not-log");
  });

  it("denies when evaluation throws and ignores bootstrap-phase gates at request time", async () => {
    FeatureFlagRuntime.useClient({
      metadata: { domain: "nest-integration", name: "throwing" },
      providerStatus: "READY",
      getBooleanValue: () => {
        throw new Error("client exploded");
      },
    } as any);
    await request(app.getHttpServer()).get("/nest-flags/throwing").expect(404);

    const flags = { "nest.flag.bootstrap": false };
    FeatureFlagRuntime.useClient(flagClient(flags));
    const gates = forNestRouteGates.routeGatesFor(
      NestFlagsController,
      "bootstrap"
    );
    expect(gates).toContainEqual(
      expect.objectContaining({
        keys: ["nest.flag.bootstrap"],
        phase: "bootstrap",
      })
    );
    const response = await request(app.getHttpServer())
      .get("/nest-flags/bootstrap")
      .expect(200);
    expect(response.body).toEqual({ ok: true, route: "bootstrap" });
  });

  it("reports readiness status reflecting the installed gate and provider", () => {
    FeatureFlagRuntime.useClient(
      flagClient(
        { "nest.flag.toggle": true },
        { domain: "nest-integration", name: "mutable" }
      )
    );
    const status = getFeatureFlagNestStatus();
    expect(status).toMatchObject({
      ready: true,
      provider: {
        status: "READY",
        domain: "nest-integration",
        provider: "mutable",
      },
      routeGate: {
        framework: "nest",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof getRouteGateEvaluator()).toBe("function");
  });
});
