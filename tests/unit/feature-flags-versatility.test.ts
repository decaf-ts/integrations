import { Metadata } from "@decaf-ts/decoration";
import { Model } from "@decaf-ts/decorator-validation";
import { InternalError } from "@decaf-ts/db-decorators";
import {
  evaluateRequestRouteGates,
  routeGatesFor,
  type RouteGateEvaluator,
} from "@decaf-ts/for-http/server";
import {
  EngineCapabilityFeatureFlagService,
  EnvironmentFeatureFlagProvider,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_RENDER_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FEATURE_FLAG_UI_GATE_KEY,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  FeatureFlagService,
  engineCapabilityFlagKey,
  engineCapabilityFlagRegistry,
  featureFlag,
  featureRender,
  featureRoute,
  featureService,
  InMemoryFeatureFlagProvider,
  type EvaluationContext,
  type FeatureFlagProvider,
  type JsonValue,
  type ResolutionDetails,
} from "../../src/feature-flags";

type RawProvider = FeatureFlagProvider & {
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
};

function contextualProvider(): RawProvider {
  const enabledFor = (context?: EvaluationContext) =>
    context?.targetingKey === "request" || context?.targetingKey === "render";
  return {
    metadata: { name: "contextual" },
    async resolveBooleanEvaluation(
      _key: string,
      defaultValue: boolean,
      context?: EvaluationContext
    ) {
      return { value: enabledFor(context), reason: "TARGETING_MATCH" };
    },
    async resolveStringEvaluation(_key: string, defaultValue: string) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveNumberEvaluation(_key: string, defaultValue: number) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveObjectEvaluation<T extends JsonValue>(
      _key: string,
      defaultValue: T
    ) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveEvaluation(_key: string, context?: EvaluationContext) {
      return { value: enabledFor(context), reason: "TARGETING_MATCH" };
    },
  };
}

function platformDefaultsProvider(name: string): Omit<RawProvider, "resolveEvaluation"> {
  return {
    metadata: { name },
    async resolveBooleanEvaluation(_key, defaultValue) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveStringEvaluation(_key, defaultValue) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveNumberEvaluation(_key, defaultValue) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
    async resolveObjectEvaluation<T extends JsonValue>(_key, defaultValue: T) {
      return { value: defaultValue, reason: "DEFAULT" };
    },
  };
}

describe("FeatureFlagRuntime swap versatility", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("keeps decorator and gate metadata identical across configure/useClient while reading the swapped client lazily", async () => {
    @featureFlag("modelGate")
    class GatedModel extends Model {
      @featureFlag("fieldGate")
      public note!: string;

      @featureRoute("memberRoute")
      public action() {
        return "ok";
      }
    }

    @featureFlag("routeGate")
    class GatedController {
      public list() {
        return "ok";
      }
    }

    @featureRoute("explicitRoute")
    class ExplicitRouteController {}

    class MemberRouteController {
      @featureRoute("memberRoute")
      public list() {
        return "ok";
      }
    }

    @featureRender("renderGate")
    class RenderedModel extends Model {}

    @featureService("serviceGate")
    class ServicedModel extends Model {}

    const fieldGateKey = Metadata.key(
      "ui",
      "properties",
      "note",
      "visibility-gates"
    );
    const gatesOf = (target: object, key: string) =>
      (Metadata.get(target as any, key) as any[]) ?? [];

    const modelGatesBefore = gatesOf(GatedModel, FEATURE_FLAG_UI_GATE_KEY);
    const renderGatesBefore = gatesOf(RenderedModel, FEATURE_FLAG_UI_GATE_KEY);
    const modelPredicate = modelGatesBefore[0].predicate;
    const renderPredicate = renderGatesBefore[0].predicate;

    const capture = () => ({
      modelKey: Metadata.get(GatedModel, FEATURE_FLAG_MODEL_KEY),
      serviceKey: Metadata.get(GatedModel, FEATURE_FLAG_SERVICE_KEY),
      blockKey: Metadata.get(GatedModel, FEATURE_FLAG_BLOCK_KEY),
      renderKey: Metadata.get(RenderedModel, FEATURE_FLAG_RENDER_KEY),
      serviceOnlyKey: Metadata.get(ServicedModel, FEATURE_FLAG_SERVICE_KEY),
      modelGates: gatesOf(GatedModel, FEATURE_FLAG_UI_GATE_KEY).map((gate) => ({
        id: gate.id,
        kind: gate.kind,
      })),
      renderGates: gatesOf(RenderedModel, FEATURE_FLAG_UI_GATE_KEY).map(
        (gate) => ({ id: gate.id, kind: gate.kind })
      ),
      fieldGates: gatesOf(GatedModel, fieldGateKey).map((gate) => ({
        id: gate.id,
        kind: gate.kind,
      })),
      controllerRoutes: routeGatesFor(GatedController),
      explicitRoutes: routeGatesFor(ExplicitRouteController),
      methodRoutes: routeGatesFor(MemberRouteController, "list"),
    });

    const before = capture();
    expect(before.modelKey).toMatchObject({
      features: ["modelGate"],
      match: "any",
    });
    expect(before.serviceKey).toMatchObject({ features: ["modelGate"] });
    expect(before.renderKey).toMatchObject({ features: ["renderGate"] });
    expect(before.serviceOnlyKey).toMatchObject({ features: ["serviceGate"] });
    expect(before.modelGates).toHaveLength(1);
    expect(before.renderGates).toHaveLength(1);
    expect(before.fieldGates).toHaveLength(1);
    expect(before.controllerRoutes).toEqual([
      expect.objectContaining({
        keys: ["routeGate"],
        phase: "request",
        source: "controller",
      }),
    ]);
    expect(before.explicitRoutes[0]).toMatchObject({
      keys: ["explicitRoute"],
      source: "controller",
    });
    expect(before.methodRoutes[0]).toMatchObject({
      keys: ["memberRoute"],
      source: "method",
    });

    const keys = [
      "modelGate",
      "fieldGate",
      "renderGate",
      "routeGate",
      "explicitRoute",
      "memberRoute",
      "serviceGate",
    ];
    const runtimeEvaluator: RouteGateEvaluator = (gate) => {
      const client = FeatureFlagRuntime.client();
      const values = gate.keys.map((key) =>
        client.getBooleanValue(key, false)
      );
      return gate.match === "all"
        ? values.every(Boolean)
        : values.some(Boolean);
    };
    const evaluateControllerRoute = () =>
      evaluateRequestRouteGates(
        routeGatesFor(GatedController),
        { route: { method: "GET", path: "/gated", operation: "list" } },
        runtimeEvaluator
      );

    await FeatureFlagRuntime.configure({
      provider: new InMemoryFeatureFlagProvider({
        modelGate: true,
        fieldGate: true,
        renderGate: true,
        routeGate: true,
        explicitRoute: true,
        memberRoute: true,
        serviceGate: true,
      }),
      keys,
      domain: "swap-contract",
    });

    expect(capture()).toEqual(before);
    expect(gatesOf(GatedModel, FEATURE_FLAG_UI_GATE_KEY)[0].predicate).toBe(
      modelPredicate
    );
    expect(modelPredicate({})).toBe(true);
    expect(renderPredicate({})).toBe(true);
    await expect(evaluateControllerRoute()).resolves.toEqual({
      allowed: true,
      hideAs: 404,
    });

    const swapped = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({
        modelGate: false,
        fieldGate: false,
        renderGate: false,
        routeGate: false,
        explicitRoute: false,
        memberRoute: false,
        serviceGate: false,
      }),
      keys,
      domain: "swap-contract",
    });
    await swapped.initialize();
    FeatureFlagRuntime.useClient(swapped);

    expect(FeatureFlagRuntime.client()).toBe(swapped);
    expect(capture()).toEqual(before);
    expect(gatesOf(GatedModel, FEATURE_FLAG_UI_GATE_KEY)[0].predicate).toBe(
      modelPredicate
    );
    expect(modelPredicate({})).toBe(false);
    expect(renderPredicate({})).toBe(false);
    await expect(evaluateControllerRoute()).resolves.toEqual({
      allowed: false,
      hideAs: 404,
    });
  });

  it("honors runtime context and per-request/render globalProps overrides in UI gate predicates", async () => {
    @featureRender("contextGate")
    class ContextRendered extends Model {}

    const gate = (
      Metadata.get(ContextRendered, FEATURE_FLAG_UI_GATE_KEY) as any[]
    )[0];
    const engine = new FeatureFlagEngine({
      provider: contextualProvider(),
      keys: ["contextGate"],
    });
    await engine.initialize({ targetingKey: "runtime" });
    await engine.warm({ targetingKey: "request" });
    await engine.warm({ targetingKey: "render" });
    FeatureFlagRuntime.useClient(engine);

    expect(FeatureFlagRuntime.context()).toEqual({ targetingKey: "runtime" });
    expect(gate.predicate({})).toBe(false);
    expect(
      gate.predicate({
        globalProps: { evaluationContext: { targetingKey: "request" } },
      })
    ).toBe(true);
    expect(
      gate.predicate({
        globalProps: { featureFlagContext: { targetingKey: "render" } },
      })
    ).toBe(true);
    expect(
      gate.predicate({
        globalProps: {
          evaluationContext: { targetingKey: "runtime" },
          featureFlagContext: { targetingKey: "request" },
        },
      })
    ).toBe(false);
  });

  it("keeps register(...keys) as a swap point across useClient", async () => {
    FeatureFlagRuntime.register("pendingKey");
    const registry = { pendingKey: true, alpha: true, liveKey: true };
    const first = new FeatureFlagEngine({
      provider: new EnvironmentFeatureFlagProvider({ registry }),
      keys: ["alpha"],
    });
    await first.initialize();
    FeatureFlagRuntime.useClient(first);

    expect(first.registeredKeys()).toEqual(
      expect.arrayContaining(["alpha", "pendingKey"])
    );
    expect(first.getBooleanValue("pendingKey", false)).toBe(true);

    FeatureFlagRuntime.register("liveKey");
    expect(first.registeredKeys()).toContain("liveKey");
    expect(first.getBooleanValue("liveKey", false)).toBe(true);

    const second = new FeatureFlagEngine({
      provider: new EnvironmentFeatureFlagProvider({ registry }),
      keys: ["alpha"],
    });
    await second.initialize();
    FeatureFlagRuntime.useClient(second);

    expect(second.registeredKeys()).toEqual(
      expect.arrayContaining(["alpha", "pendingKey", "liveKey"])
    );
    expect(second.getBooleanValue("pendingKey", false)).toBe(true);
    expect(second.getBooleanValue("liveKey", false)).toBe(true);
  });
});

describe("FeatureFlagEngine per-context snapshots and fail-closed refresh", () => {
  it("isolates warmed contexts across explicit-context getters and snapshot()", async () => {
    const provider: RawProvider = {
      ...platformDefaultsProvider("per-context"),
      async resolveEvaluation(_key, context) {
        return {
          value: context?.targetingKey === "u1",
          reason: "TARGETING_MATCH",
        };
      },
    };
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["alpha"],
    });
    await engine.initialize({ targetingKey: "u1" });
    await engine.warm({ targetingKey: "u2" });

    expect(engine.currentContext).toEqual({ targetingKey: "u1" });
    expect(engine.getBooleanValue("alpha", true, { targetingKey: "u1" })).toBe(
      true
    );
    expect(engine.getBooleanValue("alpha", true, { targetingKey: "u2" })).toBe(
      false
    );
    expect(engine.getBooleanValue("alpha", true)).toBe(true);
    expect(
      engine.getBooleanDetails("alpha", true, { targetingKey: "u2" })
    ).toMatchObject({
      flagKey: "alpha",
      value: false,
      reason: "TARGETING_MATCH",
    });
    expect(engine.snapshot({ targetingKey: "u1" }).alpha).toMatchObject({
      value: true,
    });
    expect(engine.snapshot({ targetingKey: "u2" }).alpha).toMatchObject({
      value: false,
    });
    expect(engine.snapshot().alpha).toMatchObject({ value: true });

    await engine.setContext({ targetingKey: "u2" });
    expect(engine.currentContext).toEqual({ targetingKey: "u2" });
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    expect(engine.getBooleanValue("alpha", true, { targetingKey: "u1" })).toBe(
      true
    );
  });

  it("keeps interleaved request contexts isolated without shared context mutation", async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    let notifyA!: () => void;
    let notifyB!: () => void;
    const startedA = new Promise<void>((resolve) => {
      notifyA = resolve;
    });
    const startedB = new Promise<void>((resolve) => {
      notifyB = resolve;
    });
    const observed: string[] = [];
    const provider: RawProvider = {
      ...platformDefaultsProvider("interleaved"),
      resolveEvaluation(_key, context) {
        const id = String(context?.targetingKey ?? "");
        observed.push(id);
        if (id === "request-a") {
          return new Promise<ResolutionDetails<unknown>>((resolve) => {
            releaseA = () => resolve({ value: true, reason: "TARGETING_MATCH" });
            notifyA();
          });
        }
        if (id === "request-b") {
          return new Promise<ResolutionDetails<unknown>>((resolve) => {
            releaseB = () => resolve({ value: false, reason: "TARGETING_MATCH" });
            notifyB();
          });
        }
        return Promise.resolve({ value: false, reason: "STATIC" });
      },
    };
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["routeFlag"],
    });
    const baseContext: EvaluationContext = { targetingKey: "base" };
    const contextA: EvaluationContext = { targetingKey: "request-a" };
    const contextB: EvaluationContext = { targetingKey: "request-b" };
    await engine.initialize(baseContext);

    const refreshA = engine.refresh(contextA);
    const refreshB = engine.refresh(contextB);
    await Promise.all([startedA, startedB]);
    releaseB();
    await refreshB;
    releaseA();
    await refreshA;

    expect(observed).toEqual(
      expect.arrayContaining(["base", "request-a", "request-b"])
    );
    expect(engine.currentContext).toEqual(baseContext);
    expect(engine.getBooleanDetails("routeFlag", false, contextA)).toMatchObject(
      {
        value: true,
        reason: "TARGETING_MATCH",
      }
    );
    expect(engine.getBooleanDetails("routeFlag", false, contextB)).toMatchObject(
      {
        value: false,
        reason: "TARGETING_MATCH",
      }
    );
    expect(engine.getBooleanValue("routeFlag", false, contextA)).toBe(true);
    expect(engine.getBooleanValue("routeFlag", false, contextB)).toBe(false);
    expect(engine.getBooleanValue("routeFlag", true)).toBe(false);
  });

  it("swaps snapshots atomically while a refresh is blocked", async () => {
    let phase = 1;
    let releaseBeta!: () => void;
    let notifyBetaStarted!: () => void;
    const betaStarted = new Promise<void>((resolve) => {
      notifyBetaStarted = resolve;
    });
    const provider: RawProvider = {
      ...platformDefaultsProvider("atomic"),
      resolveEvaluation(key) {
        if (phase === 1) {
          return Promise.resolve({ value: true, reason: "STATIC" });
        }
        if (key === "alpha") {
          return Promise.resolve({ value: false, reason: "STATIC" });
        }
        return new Promise((resolve) => {
          releaseBeta = () => resolve({ value: false, reason: "STATIC" });
          notifyBetaStarted();
        });
      },
    };
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["alpha", "beta"],
    });
    await engine.initialize();
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanValue("beta", false)).toBe(true);

    phase = 2;
    const refresh = engine.refresh();
    await betaStarted;
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanValue("beta", false)).toBe(true);

    releaseBeta();
    await refresh;
    expect(engine.getBooleanValue("alpha", false)).toBe(false);
    expect(engine.getBooleanValue("beta", false)).toBe(false);
  });

  const refreshFailureCases: Array<{
    label: string;
    failure: () => ResolutionDetails<unknown> | Promise<ResolutionDetails<unknown>>;
    errorCode: string;
    errorMessage?: string;
  }> = [
    {
      label: "throws",
      failure: () => {
        throw new Error("refresh boom");
      },
      errorCode: "GENERAL",
      errorMessage: "refresh boom",
    },
    {
      label: "returns error details",
      failure: () => ({
        value: undefined,
        reason: "ERROR",
        errorCode: "GENERAL",
        errorMessage: "provider unavailable",
      }),
      errorCode: "GENERAL",
      errorMessage: "provider unavailable",
    },
    {
      label: "returns undefined",
      failure: () => undefined as unknown as ResolutionDetails<unknown>,
      errorCode: "FLAG_NOT_FOUND",
    },
  ];

  it.each(refreshFailureCases)(
    "serves caller defaults with error details when the provider $label on refresh",
    async ({ failure, errorCode, errorMessage }) => {
      let failing = false;
      const provider: RawProvider = {
        ...platformDefaultsProvider("fail-closed"),
        async resolveEvaluation(_key) {
          if (!failing) return { value: true, reason: "STATIC" };
          return await failure();
        },
      };
      const engine = new FeatureFlagEngine({
        provider,
        keys: ["alpha"],
      });
      await engine.initialize();
      expect(engine.getBooleanValue("alpha", false)).toBe(true);

      failing = true;
      await engine.refresh();

      const details = engine.getBooleanDetails("alpha", false);
      expect(details).toMatchObject({
        flagKey: "alpha",
        value: false,
        reason: "ERROR",
        errorCode,
      });
      if (errorMessage !== undefined) {
        expect(details.errorMessage).toBe(errorMessage);
      }
      expect(engine.getBooleanValue("alpha", false)).toBe(false);
      expect(engine.getStringDetails("alpha", "fallback")).toMatchObject({
        value: "fallback",
        errorCode,
      });
    }
  );

  it("does not serve a prior snapshot after a later initialize() fails", async () => {
    let failInitialize = false;
    const provider: RawProvider = {
      ...platformDefaultsProvider("reinitialize"),
      async initialize() {
        if (failInitialize) throw new Error("init boom");
      },
      async resolveEvaluation() {
        return { value: true, reason: "STATIC" };
      },
    };
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["alpha"],
    });
    await engine.initialize();
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.snapshot().alpha).toMatchObject({ value: true });

    failInitialize = true;
    await expect(engine.initialize()).rejects.toThrow("init boom");

    expect(engine.providerStatus).toBe("ERROR");
    expect(engine.getBooleanValue("alpha", false)).toBe(false);
    expect(engine.getBooleanDetails("alpha", false)).toMatchObject({
      value: false,
      errorCode: "PROVIDER_NOT_READY",
    });
    expect(engine.snapshot()).toEqual({});
  });
});

describe("FeatureFlagService and EngineCapabilityFeatureFlagService compatibility", () => {
  it("initializes FeatureFlagService with a custom reader and evaluates flags", async () => {
    const service = new FeatureFlagService();
    const reader = {
      read: async () => ({ featureAlpha: true, featureBeta: false }),
    };
    await service.initialize({ reader: reader as any });

    expect(service.providerStatus).toBe("READY");
    expect(service.isEnabled("featureAlpha")).toBe(true);
    expect(service.isEnabled("featureBeta")).toBe(false);
    expect(await service.resolveFeatureFlags()).toEqual({
      featureAlpha: true,
      featureBeta: false,
    });
  });

  it("constructs EngineCapabilityFeatureFlagService as its own class and fails closed on undeclared features", async () => {
    const capabilityManifest = {
      engines: [
        {
          engineId: "local",
          capabilities: [
            { feature: "codeMode", verdict: "SUPPORTED" as const },
            { feature: "workflowLookup", verdict: "NOT_SUPPORTED" as const },
            { feature: "whileUntil", verdict: "EXTENSION_POINT" as const },
          ],
        },
      ],
      defaultEngineId: "local",
    };
    const registry = engineCapabilityFlagRegistry(capabilityManifest);
    expect(registry).toMatchObject({
      engineLocal: true,
      engineLocalCodeMode: true,
      engineLocalWorkflowLookup: false,
      engineLocalWhileUntil: false,
    });
    expect(registry).not.toHaveProperty("engineLocalUndeclared");
    expect(engineCapabilityFlagKey("local", "codeMode")).toBe(
      "engineLocalCodeMode"
    );

    const base = new FeatureFlagService();
    const service = new EngineCapabilityFeatureFlagService();
    expect(service).toBeInstanceOf(EngineCapabilityFeatureFlagService);
    expect(service).not.toBe(base);

    await service.initialize({ manifest: capabilityManifest });
    expect(service.isEngineEnabled("local")).toBe(true);
    expect(service.isEngineEnabled("missingEngine")).toBe(false);
    expect(service.isEngineFeatureEnabled("local", "codeMode")).toBe(true);
    expect(service.isEngineFeatureEnabled("local", "workflowLookup")).toBe(
      false
    );
    expect(service.isEngineFeatureEnabled("local", "whileUntil")).toBe(false);
    expect(service.isEngineFeatureEnabled("local", "undeclared")).toBe(false);
    expect(service.isEnabled("engineLocalCodeMode")).toBe(true);
    expect(service.isEnabled("engineLocalUndeclared")).toBe(false);

    const resolved = await service.resolveFeatureFlags();
    expect(resolved).toMatchObject({
      engineLocal: true,
      engineLocalCodeMode: true,
      engineLocalWorkflowLookup: false,
      engineLocalWhileUntil: false,
    });
    expect(resolved).not.toHaveProperty("engineLocalUndeclared");
    await expect(
      service.isEnabledForSubject("engineLocalUndeclared", {
        subjectType: "user",
        subjectKey: "u1",
      })
    ).resolves.toBe(false);
    await expect(service.syncFromEnvironment()).rejects.toBeInstanceOf(
      InternalError
    );
  });
});
