/**
 * @module integrations/e2e/feature-flags
 * @summary End-to-end feature-flag flows across shipped pieces.
 * @description Runs real Express and Nest HTTP apps with the default route-gate
 * evaluator against a real in-process OFREP HTTP server (`OfrepTestServer`, no
 * mocked fetch): config -> OFREP HTTP -> engine/runtime -> route gate, plus
 * SSE invalidation and fail-closed behaviour when flags are missing, errored,
 * malformed or the server is unavailable.
 *
 * Naming note: `validate-test-layout` requires the e2e category to use the
 * `.e2e.ts` suffix (Jest's `testRegex` matches it as well as `.test.ts`).
 */
import "reflect-metadata";
import { createRequire } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import request from "supertest";
import { jest } from "@jest/globals";
import {
  Controller,
  Get,
  UseGuards,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  FeatureFlagRouteGuard,
  getRouteGateEvaluator as getNestRouteGateEvaluator,
  setRouteGateEvaluator as setNestRouteGateEvaluator,
} from "@decaf-ts/for-nest";
import {
  gatedHandlers,
  getRouteGateEvaluator as getExpressRouteGateEvaluator,
  setRouteGateEvaluator as setExpressRouteGateEvaluator,
} from "@decaf-ts/for-express";
import {
  FeatureFlagEngine,
  FeatureFlagRuntime,
  OfrepProvider,
  featureRoute,
} from "../../src/feature-flags";
import {
  createFeatureFlagRouteGateEvaluator,
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "../../src/feature-flags/express";
import {
  FeatureFlagModule,
  getFeatureFlagNestStatus,
  installFeatureFlagNestRouteGateEvaluator,
} from "../../src/feature-flags/nest";
import { OfrepTestServer } from "../helpers/ofrep/server";
import { waitFor } from "../helpers/feature-flags/async";

jest.setTimeout(60_000);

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

const forNestRouteGates = await loadForNestRouteGates();

class ExpressE2ERoutes {
  @featureRoute({ hideAs: 404 }, "e2e.alpha")
  alpha(_req: any, res: any) {
    res.json({ ok: true, route: "alpha" });
  }

  @featureRoute({ hideAs: 403 }, "e2e.beta")
  beta(_req: any, res: any) {
    res.json({ ok: true, route: "beta" });
  }

  @featureRoute({ match: "all" }, "e2e.alpha", "e2e.beta")
  both(_req: any, res: any) {
    res.json({ ok: true, route: "both" });
  }

  @featureRoute({ match: "any" }, "e2e.alpha", "e2e.beta")
  either(_req: any, res: any) {
    res.json({ ok: true, route: "either" });
  }

  @featureRoute({ hideAs: 404 }, "e2e.missing")
  missing(_req: any, res: any) {
    res.json({ ok: true, route: "missing" });
  }
}

function buildExpressApp() {
  const app = express();
  app.use(express.json());
  const routes = new ExpressE2ERoutes();
  const handlers: Array<[string, string]> = [
    ["/e2e/alpha", "alpha"],
    ["/e2e/beta", "beta"],
    ["/e2e/both", "both"],
    ["/e2e/either", "either"],
    ["/e2e/missing", "missing"],
  ];
  for (const [routePath, method] of handlers) {
    app.get(
      routePath,
      ...gatedHandlers(
        (req: any, res: any) =>
          (routes as any)[method](req, res),
        ExpressE2ERoutes,
        method
      )
    );
  }
  return app;
}

function nestGate(keys: string[], overrides: Record<string, unknown> = {}) {
  return {
    keys,
    match: "any",
    phase: "request",
    hideAs: 404,
    source: "controller",
    ...overrides,
  };
}

@Controller("e2e-nest")
class NestE2EController {
  @Get("alpha")
  @UseGuards(FeatureFlagRouteGuard)
  alpha() {
    return { ok: true, route: "nest-alpha" };
  }

  @Get("beta")
  @UseGuards(FeatureFlagRouteGuard)
  beta() {
    return { ok: true, route: "nest-beta" };
  }
}

forNestRouteGates.appendRouteGate(
  NestE2EController,
  nestGate(["e2e.nest.alpha"], { hideAs: 404 }),
  "alpha"
);
forNestRouteGates.appendRouteGate(
  NestE2EController,
  nestGate(["e2e.nest.beta"], { hideAs: 403 }),
  "beta"
);

const EXPRESS_KEYS = [
  "e2e.alpha",
  "e2e.beta",
  "e2e.missing",
];
const NEST_KEYS = ["e2e.nest.alpha", "e2e.nest.beta"];

describe("feature-flags e2e: Express app + default route gate + real OFREP HTTP", () => {
  let app: express.Express;
  let server: OfrepTestServer | undefined;
  let providers: OfrepProvider[] = [];

  async function startServer(delayMs = 0): Promise<OfrepTestServer> {
    server = new OfrepTestServer({
      flags: [
        { key: "e2e.alpha", value: true, reason: "STATIC" },
        { key: "e2e.beta", value: false, reason: "DISABLED" },
      ],
      delayMs,
    });
    await server.start();
    return server;
  }

  async function configure(
    options: {
      keys?: string[];
      changeDetection?: "polling" | "sse";
      fetchImpl?: typeof fetch;
    } = {}
  ): Promise<{ provider: OfrepProvider; engine: FeatureFlagEngine }> {
    const provider = new OfrepProvider({
      baseUrl: server!.baseUrl,
      changeDetection: options.changeDetection ?? "polling",
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    providers.push(provider);
    const engine = (await FeatureFlagRuntime.configure({
      provider,
      keys: options.keys ?? EXPRESS_KEYS,
      ttlMs: 60_000,
      domain: "e2e-express",
    })) as FeatureFlagEngine;
    return { provider, engine };
  }

  beforeAll(() => {
    app = buildExpressApp();
  });

  beforeEach(async () => {
    FeatureFlagRuntime.reset();
    setExpressRouteGateEvaluator(undefined);
    await installFeatureFlagExpressRouteGateEvaluator();
    await startServer();
  });

  afterEach(async () => {
    FeatureFlagRuntime.reset();
    setExpressRouteGateEvaluator(undefined);
    const running = providers;
    providers = [];
    await Promise.allSettled(running.map((provider) => provider.shutdown()));
    if (server) {
      await server.stop();
      server = undefined;
    }
    jest.restoreAllMocks();
  });

  it("evaluates per-request route gates from real OFREP HTTP flags and flips on refresh", async () => {
    const { engine } = await configure();
    const status = getFeatureFlagExpressStatus();
    expect(status).toMatchObject({
      ready: true,
      provider: { status: "READY", domain: "e2e-express" },
      routeGate: {
        framework: "express",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof getExpressRouteGateEvaluator()).toBe("function");

    await request(app).get("/e2e/alpha").expect(200, {
      ok: true,
      route: "alpha",
    });
    await request(app).get("/e2e/beta").expect(403);
    await request(app).get("/e2e/both").expect(404);
    await request(app).get("/e2e/either").expect(200, {
      ok: true,
      route: "either",
    });
    await request(app).get("/e2e/missing").expect(404);

    const paths = server!.requests.map((entry) => entry.pathname);
    expect(paths).toContain("/ofrep/v1/evaluate/flags/e2e.alpha");
    expect(paths).toContain("/ofrep/v1/evaluate/flags/e2e.beta");
    expect(paths).toContain("/ofrep/v1/evaluate/flags/e2e.missing");
    for (const recorded of server!.requests) {
      expect(recorded.method).toBe("POST");
      expect(recorded.context).toEqual({});
    }

    server!.setFlag({ key: "e2e.alpha", value: false, reason: "DISABLED" });
    server!.setFlag({ key: "e2e.beta", value: true, reason: "STATIC" });
    const beforeRefresh = server!.requests.length;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    expect(server!.requests.length).toBeGreaterThan(beforeRefresh);
    expect(
      server!.requests
        .slice(beforeRefresh)
        .map((entry) => entry.pathname)
    ).toEqual(
      expect.arrayContaining([
        "/ofrep/v1/evaluate/flags/e2e.alpha",
        "/ofrep/v1/evaluate/flags/e2e.beta",
      ])
    );

    expect(engine.getBooleanValue("e2e.alpha", true)).toBe(false);
    await request(app).get("/e2e/alpha").expect(404);
    await request(app).get("/e2e/beta").expect(200, {
      ok: true,
      route: "beta",
    });
    await request(app).get("/e2e/both").expect(404);
    await request(app).get("/e2e/either").expect(200);

    server!.setFlag({ key: "e2e.alpha", value: true, reason: "STATIC" });
    await FeatureFlagRuntime.invalidate();
    await request(app).get("/e2e/alpha").expect(200);
    await request(app).get("/e2e/both").expect(200, {
      ok: true,
      route: "both",
    });
  });

  it("invalidates route gates from a real OFREP SSE stream and closes sockets on reset", async () => {
    server!.setEventStreams([
      { type: "sse", url: `${server!.baseUrl}${server!.ssePath}` },
    ]);
    const { provider } = await configure({
      keys: ["e2e.alpha", "e2e.beta"],
      changeDetection: "sse",
    });
    await waitFor(
      () => provider.sseConnected && server!.sseConnections.length === 1,
      5_000
    );
    expect(server!.sseConnections[0].pathname).toBe("/ofrep/v1/events");

    const events: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    await request(app).get("/e2e/alpha").expect(200);
    await request(app).get("/e2e/beta").expect(403);

    server!.setFlag({ key: "e2e.alpha", value: false, reason: "DISABLED" });
    server!.setFlag({ key: "e2e.beta", value: true, reason: "STATIC" });
    const sent = server!.broadcastSse(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e2","lastModified":"1700"}\n\n'
    );
    expect(sent).toBe(1);

    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === "refresh" && event.reason === "invalidation"
        ) &&
        FeatureFlagRuntime.client().getBooleanValue("e2e.alpha", true) ===
          false,
      5_000
    );
    const refetch = server!.requests.find(
      (entry) =>
        entry.pathname === "/ofrep/v1/evaluate/flags" &&
        entry.searchParams.flagConfigEtag === "e2"
    );
    expect(refetch).toBeDefined();
    expect(refetch!.searchParams.flagConfigLastModified).toBe("1700");
    await request(app).get("/e2e/alpha").expect(404);
    await request(app).get("/e2e/beta").expect(200, {
      ok: true,
      route: "beta",
    });

    FeatureFlagRuntime.reset();
    await waitFor(() => !provider.sseConnected, 5_000);
    await waitFor(() => server!.sseConnections[0].closed, 5_000);
    unsubscribe();
  });

  it("fails closed for missing and errored flags, then recovers after a real refresh", async () => {
    // No runtime client configured at all: the default lazy environment engine
    // has no such key, so the route gate must deny.
    await request(app).get("/e2e/alpha").expect(404);

    FeatureFlagRuntime.reset();
    server!.setFailure({ status: 500 });
    const { engine } = await configure({ keys: ["e2e.alpha", "e2e.missing"] });
    expect(engine.getBooleanDetails("e2e.alpha", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    await request(app).get("/e2e/alpha").expect(404);
    await request(app).get("/e2e/missing").expect(404);

    // Malformed JSON from the provider is a PARSE_ERROR and still fails closed.
    server!.setFailure({
      status: 200,
      rawBody: "not-json",
      contentType: "application/json",
    });
    await FeatureFlagRuntime.refresh();
    expect(engine.getBooleanDetails("e2e.alpha", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "PARSE_ERROR",
    });
    await request(app).get("/e2e/alpha").expect(404);

    // Recover: restore a valid flag response and refresh explicitly.
    server!.setFailure(undefined);
    server!.setFlag({ key: "e2e.alpha", value: true, reason: "STATIC" });
    await FeatureFlagRuntime.refresh();
    expect(engine.getBooleanValue("e2e.alpha", false)).toBe(true);
    await request(app).get("/e2e/alpha").expect(200, {
      ok: true,
      route: "alpha",
    });
    // A missing server-side flag keeps returning FLAG_NOT_FOUND / deny.
    expect(engine.getBooleanDetails("e2e.missing", false)).toMatchObject({
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await request(app).get("/e2e/missing").expect(404);
  });

  it("fails closed when the OFREP server is unavailable and uses a real custom evaluator client", async () => {
    const { engine } = await configure({ keys: ["e2e.alpha"] });
    await request(app).get("/e2e/alpha").expect(200);

    await server!.stop();
    server = undefined;
    await FeatureFlagRuntime.refresh();
    expect(engine.getBooleanDetails("e2e.alpha", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    await request(app).get("/e2e/alpha").expect(404);

    const evaluator = createFeatureFlagRouteGateEvaluator({
      getBooleanValue: (key: string, defaultValue = false) =>
        key === "e2e.alpha" ? true : defaultValue,
    });
    expect(
      evaluator(
        {
          keys: ["e2e.alpha"],
          match: "any",
          phase: "request",
          hideAs: 404,
          source: "controller",
        },
        { phase: "request" } as any
      )
    ).toBe(true);
  });
});

describe("feature-flags e2e: Nest app + default route gate + real OFREP HTTP", () => {
  let app: INestApplication;
  let server: OfrepTestServer | undefined;
  let providers: OfrepProvider[] = [];

  async function configure(keys = NEST_KEYS): Promise<FeatureFlagEngine> {
    const provider = new OfrepProvider({ baseUrl: server!.baseUrl });
    providers.push(provider);
    return (await FeatureFlagRuntime.configure({
      provider,
      keys,
      ttlMs: 60_000,
      domain: "e2e-nest",
    })) as FeatureFlagEngine;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FeatureFlagModule.forRoot()],
      controllers: [NestE2EController],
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
    setNestRouteGateEvaluator(undefined);
    await installFeatureFlagNestRouteGateEvaluator();
    server = new OfrepTestServer({
      flags: [
        { key: "e2e.nest.alpha", value: true, reason: "STATIC" },
        { key: "e2e.nest.beta", value: false, reason: "DISABLED" },
      ],
    });
    await server.start();
  });

  afterEach(async () => {
    FeatureFlagRuntime.reset();
    setNestRouteGateEvaluator(undefined);
    const running = providers;
    providers = [];
    await Promise.allSettled(running.map((provider) => provider.shutdown()));
    if (server) {
      await server.stop();
      server = undefined;
    }
    jest.restoreAllMocks();
  });

  it("evaluates Nest guards from real OFREP HTTP flags and flips on invalidation", async () => {
    const engine = await configure();
    const status = getFeatureFlagNestStatus();
    expect(status).toMatchObject({
      ready: true,
      provider: { status: "READY", domain: "e2e-nest" },
      routeGate: {
        framework: "nest",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof getNestRouteGateEvaluator()).toBe("function");

    await request(app.getHttpServer()).get("/e2e-nest/alpha").expect(200, {
      ok: true,
      route: "nest-alpha",
    });
    await request(app.getHttpServer()).get("/e2e-nest/beta").expect(403);
    expect(server!.requests.map((entry) => entry.pathname)).toEqual(
      expect.arrayContaining([
        "/ofrep/v1/evaluate/flags/e2e.nest.alpha",
        "/ofrep/v1/evaluate/flags/e2e.nest.beta",
      ])
    );

    server!.setFlag({
      key: "e2e.nest.alpha",
      value: false,
      reason: "DISABLED",
    });
    server!.setFlag({
      key: "e2e.nest.beta",
      value: true,
      reason: "STATIC",
    });
    await FeatureFlagRuntime.invalidate();
    expect(engine.getBooleanValue("e2e.nest.alpha", true)).toBe(false);
    await request(app.getHttpServer()).get("/e2e-nest/alpha").expect(404);
    await request(app.getHttpServer())
      .get("/e2e-nest/beta")
      .expect(200, { ok: true, route: "nest-beta" });
  });

  it("fails closed when the Nest provider is not configured or errored", async () => {
    // No runtime client configured: Nest guard denies.
    await request(app.getHttpServer()).get("/e2e-nest/alpha").expect(404);

    FeatureFlagRuntime.reset();
    server!.setFailure({ status: 503 });
    const engine = await configure(["e2e.nest.alpha"]);
    expect(engine.getBooleanDetails("e2e.nest.alpha", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    await request(app.getHttpServer()).get("/e2e-nest/alpha").expect(404);

    server!.setFailure(undefined);
    server!.setFlag({
      key: "e2e.nest.alpha",
      value: true,
      reason: "STATIC",
    });
    await FeatureFlagRuntime.refresh();
    await request(app.getHttpServer()).get("/e2e-nest/alpha").expect(200);
  });
});
