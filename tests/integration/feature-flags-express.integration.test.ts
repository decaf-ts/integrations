import express from "express";
import request from "supertest";
import { jest } from "@jest/globals";
import {
  gatedHandlers,
  getRouteGateEvaluator,
  routeGateEvaluatorFromClient,
  routeGateMiddleware,
  setRouteGateEvaluator,
} from "@decaf-ts/for-express";
import {
  evaluateRequestRouteGates,
  routeGatesFor,
} from "@decaf-ts/for-http/server";
import { FeatureFlagRuntime } from "../../src/feature-flags/engine/FeatureFlagRuntime";
import { featureRoute } from "../../src/feature-flags";
import {
  createFeatureFlagRouteGateEvaluator,
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "../../src/feature-flags/express";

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
      domain: options.domain ?? "express-integration",
      name: options.name,
    },
    providerStatus: options.status ?? "READY",
    getBooleanValue: (key: string, defaultValue = false) =>
      key in flags ? flags[key] : defaultValue,
  };
}

class ExpressFlagRoutes {
  @featureRoute("express.flag.toggle")
  toggle(_req: any, res: any) {
    res.json({ ok: true, route: "toggle" });
  }

  @featureRoute("express.flag.missing")
  missing(_req: any, res: any) {
    res.json({ ok: true, route: "missing" });
  }

  @featureRoute("express.flag.disabled")
  disabled(_req: any, res: any) {
    res.json({ ok: true, route: "disabled" });
  }

  @featureRoute({ hideAs: 403 }, "express.flag.forbidden")
  forbidden(_req: any, res: any) {
    res.json({ ok: true, route: "forbidden" });
  }

  @featureRoute("express.flag.throwing")
  throwing(_req: any, res: any) {
    res.json({ ok: true, route: "throwing" });
  }

  @featureRoute({ phase: "bootstrap" }, "express.flag.bootstrap")
  bootstrap(_req: any, res: any) {
    res.json({ ok: true, route: "bootstrap" });
  }
}

@featureRoute("express.flag.class")
class ExpressClassGatedRoutes {
  create(_req: any, res: any) {
    res.json({ ok: true, scope: "class" });
  }

  list(_req: any, res: any) {
    res.json({ ok: true, scope: "class" });
  }
}

function buildApp() {
  const app = express();
  app.use(express.json());
  const routes = new ExpressFlagRoutes();
  const classGated = new ExpressClassGatedRoutes();

  app.get(
    "/express-flags/toggle",
    ...gatedHandlers(
      (req, res) => routes.toggle(req, res),
      ExpressFlagRoutes,
      "toggle"
    )
  );
  app.get(
    "/express-flags/missing",
    ...gatedHandlers(
      (req, res) => routes.missing(req, res),
      ExpressFlagRoutes,
      "missing"
    )
  );
  app.get(
    "/express-flags/disabled",
    ...gatedHandlers(
      (req, res) => routes.disabled(req, res),
      ExpressFlagRoutes,
      "disabled"
    )
  );
  app.get(
    "/express-flags/forbidden",
    ...gatedHandlers(
      (req, res) => routes.forbidden(req, res),
      ExpressFlagRoutes,
      "forbidden"
    )
  );
  app.get(
    "/express-flags/throwing",
    ...gatedHandlers(
      (req, res) => routes.throwing(req, res),
      ExpressFlagRoutes,
      "throwing"
    )
  );
  app.get(
    "/express-flags/bootstrap",
    ...gatedHandlers(
      (req, res) => routes.bootstrap(req, res),
      ExpressFlagRoutes,
      "bootstrap"
    )
  );
  app.get(
    "/express-flags/manual",
    routeGateMiddleware(
      [
        {
          keys: ["express.flag.toggle"],
          match: "any",
          phase: "request",
          hideAs: 404,
          source: "controller",
        },
      ],
      {
        route: {
          method: "GET",
          path: "/express-flags/manual",
          operation: "manual",
        },
      }
    ),
    (_req, res) => res.json({ ok: true, route: "manual" })
  );
  app.post(
    "/express-class-flags",
    ...gatedHandlers(
      (req, res) => classGated.create(req, res),
      ExpressClassGatedRoutes,
      "create"
    )
  );
  app.get(
    "/express-class-flags",
    ...gatedHandlers(
      (req, res) => classGated.list(req, res),
      ExpressClassGatedRoutes,
      "list"
    )
  );
  return app;
}

describe("integrations feature-flags Express integration real-HTTP", () => {
  const app = buildApp();

  beforeAll(async () => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
    await installFeatureFlagExpressRouteGateEvaluator();
  });

  afterAll(() => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
  });

  beforeEach(async () => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
    await installFeatureFlagExpressRouteGateEvaluator();
  });

  afterEach(() => {
    FeatureFlagRuntime.reset();
    setRouteGateEvaluator(undefined);
    jest.restoreAllMocks();
  });

  it("evaluates flags per request and flips 404 to 200 to 404 without restarting", async () => {
    const flags = { "express.flag.toggle": false };
    FeatureFlagRuntime.useClient(flagClient(flags));

    await request(app).get("/express-flags/toggle").expect(404);

    flags["express.flag.toggle"] = true;
    const allowed = await request(app)
      .get("/express-flags/toggle")
      .expect(200);
    expect(allowed.body).toEqual({ ok: true, route: "toggle" });

    flags["express.flag.toggle"] = false;
    await request(app).get("/express-flags/toggle").expect(404);
    await request(app).get("/express-flags/manual").expect(404);
  });

  it("honors FeatureFlagRuntime.useClient applied after installation", async () => {
    FeatureFlagRuntime.useClient(
      flagClient({ "express.flag.toggle": false })
    );
    await request(app).get("/express-flags/toggle").expect(404);

    FeatureFlagRuntime.useClient(
      flagClient({ "express.flag.toggle": true })
    );
    await request(app).get("/express-flags/toggle").expect(200);
    await request(app).get("/express-flags/manual").expect(200);
  });

  it("denies missing/uninitialized and disabled flags with 404", async () => {
    await request(app).get("/express-flags/missing").expect(404);

    FeatureFlagRuntime.useClient(
      flagClient({
        "express.flag.disabled": false,
        "express.flag.toggle": true,
      })
    );
    await request(app).get("/express-flags/disabled").expect(404);
    await request(app).get("/express-flags/missing").expect(404);
    await request(app).get("/express-flags/toggle").expect(200);
  });

  it("honors hideAs 403 and logs gate/reason without the request body", async () => {
    const flags = {
      "express.flag.forbidden": false,
      "express.flag.class": false,
    };
    FeatureFlagRuntime.useClient(flagClient(flags));
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined as any);

    await request(app).get("/express-flags/forbidden").expect(403);
    expect(warn).toHaveBeenCalled();
    const forbiddenLog = warn.mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(forbiddenLog).toContain("route.gate.denied");
    expect(forbiddenLog).toContain("express.flag.forbidden");
    expect(forbiddenLog).toContain("forbidden");

    warn.mockClear();
    await request(app)
      .post("/express-class-flags")
      .send({ secret: "do-not-log" })
      .expect(404);
    expect(warn).toHaveBeenCalled();
    const deniedLog = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(deniedLog).toContain("route.gate.denied");
    expect(deniedLog).toContain("express.flag.class");
    expect(deniedLog).toContain("not_found");
    expect(deniedLog).not.toContain("do-not-log");
  });

  it("denies throwing clients and leaves bootstrap-phase gates out of request middleware", async () => {
    FeatureFlagRuntime.useClient({
      metadata: { domain: "express-integration", name: "throwing" },
      providerStatus: "READY",
      getBooleanValue: () => {
        throw new Error("client exploded");
      },
    } as any);
    await request(app).get("/express-flags/throwing").expect(404);

    const flags = { "express.flag.bootstrap": false };
    FeatureFlagRuntime.useClient(flagClient(flags));
    const gates = routeGatesFor(ExpressFlagRoutes, "bootstrap");
    expect(gates).toContainEqual(
      expect.objectContaining({
        keys: ["express.flag.bootstrap"],
        phase: "bootstrap",
      })
    );
    const handler = (_req: any, res: any) =>
      res.json({ ok: true, route: "bootstrap" });
    expect(
      gatedHandlers(handler as any, ExpressFlagRoutes, "bootstrap")
    ).toEqual([handler]);
    const response = await request(app)
      .get("/express-flags/bootstrap")
      .expect(200);
    expect(response.body).toEqual({ ok: true, route: "bootstrap" });
  });

  it("reports readiness status reflecting the installed gate and provider", () => {
    FeatureFlagRuntime.useClient(
      flagClient(
        { "express.flag.toggle": true },
        { domain: "express-integration", name: "mutable" }
      )
    );
    const status = getFeatureFlagExpressStatus();
    expect(status).toMatchObject({
      ready: true,
      provider: {
        status: "READY",
        domain: "express-integration",
        provider: "mutable",
      },
      routeGate: {
        framework: "express",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof getRouteGateEvaluator()).toBe("function");
  });

  it("exposes createFeatureFlagRouteGateEvaluator publicly with live runtime semantics", () => {
    FeatureFlagRuntime.useClient(
      flagClient({ "express.flag.toggle": false })
    );
    const evaluator = createFeatureFlagRouteGateEvaluator();
    const gate: any = {
      keys: ["express.flag.toggle"],
      match: "any",
      phase: "request",
      hideAs: 404,
      source: "controller",
    };
    const routeContext: any = { phase: "request" };
    expect(evaluator(gate, routeContext)).toBe(false);

    FeatureFlagRuntime.useClient(flagClient({ "express.flag.toggle": true }));
    expect(evaluator(gate, routeContext)).toBe(true);
  });

  it("has decision parity with the for-express client-bound middleware evaluator", async () => {
    const client = flagClient({
      "express.flag.alpha": false,
      "express.flag.beta": true,
    });
    FeatureFlagRuntime.useClient(client);
    const installed = getRouteGateEvaluator();
    expect(typeof installed).toBe("function");
    const reference = routeGateEvaluatorFromClient(client);
    const context = {
      method: "GET",
      route: { method: "GET", path: "/parity" },
      request: { headers: {} },
    };
    const gates: any[] = [
      {
        keys: ["express.flag.alpha", "express.flag.beta"],
        match: "any",
        phase: "request",
        hideAs: 404,
        source: "controller",
      },
      {
        keys: ["express.flag.alpha", "express.flag.beta"],
        match: "all",
        phase: "request",
        hideAs: 403,
        source: "controller",
      },
    ];
    for (const gate of gates) {
      const ours = await evaluateRequestRouteGates(
        [gate],
        context,
        installed!
      );
      const theirs = await evaluateRequestRouteGates(
        [gate],
        context,
        reference
      );
      expect(ours).toEqual(theirs);
    }
  });
});
