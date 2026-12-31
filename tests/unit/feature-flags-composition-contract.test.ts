import { jest } from "@jest/globals";
import { InternalError } from "@decaf-ts/db-decorators";
import {
  CompositeFeatureFlagProvider,
  EngineManifestFeatureFlagProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  FeatureFlagService,
  OfrepProvider,
  OpenFeatureProvider,
  RepositoryFeatureFlagProvider,
  engineCapabilityFlagRegistry,
  ruleMatches,
  type EvaluationContext,
  type FeatureFlagProvider,
  type ResolutionDetails,
} from "../../src/feature-flags";
import { gatedProvider } from "../../src/feature-flags/providers/composition";

type RawProvider = FeatureFlagProvider & {
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
};

const throwingProvider: RawProvider = {
  metadata: { name: "throwing" },
  async resolveBooleanEvaluation() {
    throw new Error("boolean boom");
  },
  async resolveStringEvaluation() {
    throw new Error("string boom");
  },
  async resolveNumberEvaluation() {
    throw new Error("number boom");
  },
  async resolveObjectEvaluation() {
    throw new Error("object boom");
  },
  async resolveEvaluation() {
    throw new Error("raw boom");
  },
};

function jsonResponse(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CompositeFeatureFlagProvider contract", () => {
  it("returns the first non-miss left-to-right, including an explicit false", async () => {
    const higher = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: false,
        label: "first",
        count: 7,
        config: { a: 1 },
      },
    });
    const lower = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: true,
        label: "second",
        count: 9,
        config: { a: 2 },
      },
    });
    const composite = new CompositeFeatureFlagProvider([higher, lower]);

    await expect(
      composite.resolveBooleanEvaluation("flag", true)
    ).resolves.toMatchObject({ value: false, reason: "STATIC" });
    await expect(
      composite.resolveStringEvaluation("label", "fallback")
    ).resolves.toMatchObject({ value: "first" });
    await expect(
      composite.resolveNumberEvaluation("count", 0)
    ).resolves.toMatchObject({ value: 7 });
    await expect(
      composite.resolveObjectEvaluation("config", {})
    ).resolves.toMatchObject({ value: { a: 1 } });
    await expect(composite.resolveEvaluation("flag", {})).resolves.toMatchObject(
      { value: false, reason: "STATIC" }
    );
  });

  it("skips missing and throwing providers and resolves from the next provider", async () => {
    const composite = new CompositeFeatureFlagProvider([
      new EnvironmentFeatureFlagProvider({ registry: {} }),
      throwingProvider,
      new EnvironmentFeatureFlagProvider({
        registry: {
          flag: true,
          label: "ok",
          count: 3,
          config: { ok: true },
        },
      }),
    ]);

    await expect(
      composite.resolveBooleanEvaluation("flag", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      composite.resolveStringEvaluation("label", "fallback")
    ).resolves.toMatchObject({ value: "ok" });
    await expect(
      composite.resolveNumberEvaluation("count", 0)
    ).resolves.toMatchObject({ value: 3 });
    await expect(
      composite.resolveObjectEvaluation("config", {})
    ).resolves.toMatchObject({ value: { ok: true } });
    await expect(composite.resolveEvaluation("flag", {})).resolves.toMatchObject(
      { value: true }
    );
  });

  it("returns the caller default with FLAG_NOT_FOUND when every provider misses", async () => {
    const composite = new CompositeFeatureFlagProvider([
      new EnvironmentFeatureFlagProvider({ registry: {} }),
      throwingProvider,
    ]);

    await expect(
      composite.resolveBooleanEvaluation("missing", true)
    ).resolves.toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      composite.resolveStringEvaluation("missing", "fallback")
    ).resolves.toMatchObject({ value: "fallback", errorCode: "FLAG_NOT_FOUND" });
    await expect(
      composite.resolveNumberEvaluation("missing", 5)
    ).resolves.toMatchObject({ value: 5, errorCode: "FLAG_NOT_FOUND" });
    await expect(
      composite.resolveObjectEvaluation("missing", { d: 1 })
    ).resolves.toMatchObject({
      value: { d: 1 },
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(composite.resolveEvaluation("missing")).resolves.toMatchObject({
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
  });
});

describe("gatedProvider composition contract", () => {
  it("forwards base lifecycle calls and preserves metadata and scoping flags", async () => {
    const base = {
      metadata: { name: "base-provider" },
      runsOn: "server" as const,
      domainScoped: true,
      initialize: jest.fn(async () => undefined),
      shutdown: jest.fn(async () => undefined),
      onContextChanged: jest.fn(async () => undefined),
      track: jest.fn(),
      resolveBooleanEvaluation: jest.fn(async () => ({
        value: true,
        reason: "STATIC" as const,
      })),
      resolveStringEvaluation: jest.fn(
        async (_key: string, defaultValue: string) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
      resolveNumberEvaluation: jest.fn(
        async (_key: string, defaultValue: number) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
      resolveObjectEvaluation: jest.fn(
        async <T,>(_key: string, defaultValue: T) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
    };
    const gate = jest.fn(async () => true);
    const gated = gatedProvider("gated-provider", base as any, gate);

    expect(gated.metadata).toEqual({ name: "gated-provider" });
    expect(gated.runsOn).toBe("server");
    expect(gated.domainScoped).toBe(true);

    const oldContext = { targetingKey: "u1" };
    const newContext = { targetingKey: "u2" };
    await gated.initialize(oldContext, "billing");
    expect(base.initialize).toHaveBeenCalledWith(oldContext, "billing");
    await gated.onContextChanged(oldContext, newContext);
    expect(base.onContextChanged).toHaveBeenCalledWith(
      oldContext,
      newContext
    );
    gated.track!("exposure", newContext, { source: "contract" });
    expect(base.track).toHaveBeenCalledWith("exposure", newContext, {
      source: "contract",
    });
    await gated.shutdown();
    expect(base.shutdown).toHaveBeenCalled();

    await expect(
      gated.resolveBooleanEvaluation("flag", false, oldContext)
    ).resolves.toMatchObject({ value: true });
    expect(gate).toHaveBeenCalled();

    const denied = gatedProvider("deny", base as any, async () => false);
    await expect(
      denied.resolveBooleanEvaluation("flag", false, oldContext)
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });
});

describe("provider/config composition contract", () => {
  afterEach(() => FeatureFlagRuntime.reset());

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

  function compositionFixture() {
    const ofrepCalls: string[] = [];
    const fetchImpl = jest.fn(
      async (url: string | URL | Request, _init?: RequestInit) => {
        const href = String(url);
        ofrepCalls.push(href);
        const key = decodeURIComponent(href.split("/").pop() ?? "");
        if (key === "ofrep.flag") {
          return jsonResponse(200, {
            key,
            value: { enabled: true },
            reason: "STATIC",
          });
        }
        if (key === "ofrep.bool") {
          return jsonResponse(200, {
            key,
            value: true,
            reason: "TARGETING_MATCH",
          });
        }
        return jsonResponse(404);
      }
    ) as unknown as typeof fetch;

    const capabilityRegistry = engineCapabilityFlagRegistry(capabilityManifest);
    const repository = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: async () => ({
          "repo.flag": true,
          "override.key": false,
        }),
      },
      { ttlMs: 60_000, failurePolicy: "fail-closed" }
    );
    const engineManifest = new EngineManifestFeatureFlagProvider({
      features: ["engine.featureEnabled"],
      flags: {
        "engine.flag": false,
        "override.key": true,
        "shared.flag": true,
        "engine.object": { tier: "pro" },
      },
    });
    const environment = new EnvironmentFeatureFlagProvider({
      registry: {
        ...capabilityRegistry,
        "env.flag": true,
        "override.key": true,
        "engine.flag": true,
        "shared.flag": false,
      },
    });
    const ofrep = new OfrepProvider({
      baseUrl: "https://flags.test",
      fetchImpl,
      timeoutMs: 1_000,
    });
    const provider = new CompositeFeatureFlagProvider([
      repository,
      engineManifest,
      environment,
      ofrep,
    ]);
    return { provider, ofrepCalls };
  }

  it("resolves engine manifest, capability, environment, repository and OFREP precedence through the runtime", async () => {
    const { provider, ofrepCalls } = compositionFixture();
    const keys = [
      "repo.flag",
      "override.key",
      "engine.flag",
      "engine.featureEnabled",
      "engine.object",
      "shared.flag",
      "env.flag",
      "engineLocal",
      "engineLocalCodeMode",
      "engineLocalWorkflowLookup",
      "engineLocalWhileUntil",
      "ofrep.flag",
      "urgent.missing",
    ];

    const engine = (await FeatureFlagRuntime.configure({
      provider,
      keys,
      domain: "billing",
    })) as FeatureFlagEngine;

    expect(engine).toBeInstanceOf(FeatureFlagEngine);
    expect(FeatureFlagRuntime.client()).toBe(engine);
    expect(engine.metadata.domain).toBe("billing");

    expect(engine.getBooleanValue("repo.flag", false)).toBe(true);
    expect(engine.getBooleanValue("override.key", true)).toBe(false);
    expect(engine.getBooleanValue("engine.flag", true)).toBe(false);
    expect(engine.getBooleanValue("engine.featureEnabled", false)).toBe(true);
    expect(engine.getBooleanValue("shared.flag", false)).toBe(true);
    expect(engine.getBooleanValue("env.flag", false)).toBe(true);
    expect(engine.getBooleanValue("engineLocal", false)).toBe(true);
    expect(engine.getBooleanValue("engineLocalCodeMode", false)).toBe(true);
    expect(engine.getBooleanValue("engineLocalWorkflowLookup", true)).toBe(
      false
    );
    expect(engine.getBooleanValue("engineLocalWhileUntil", true)).toBe(false);
    expect(engine.getBooleanValue("ofrep.flag", false)).toBe(true);
    expect(engine.getObjectValue("engine.object", {})).toEqual({
      tier: "pro",
    });
    expect(engine.getObjectValue("ofrep.flag", {})).toEqual({ enabled: true });
    expect(engine.getBooleanDetails("urgent.missing", true)).toMatchObject({
      value: true,
      errorCode: "FLAG_NOT_FOUND",
    });

    await expect(
      provider.resolveBooleanEvaluation("ofrep.bool", false, {
        targetingKey: "u1",
      })
    ).resolves.toMatchObject({ value: true, reason: "TARGETING_MATCH" });
    expect(ofrepCalls.some((url) => url.endsWith("/env.flag"))).toBe(false);
  });

  it("seeds composition from engineCapabilityFlagRegistry via a manifest provider", async () => {
    const seeded = new EngineManifestFeatureFlagProvider(
      engineCapabilityFlagRegistry(capabilityManifest)
    );

    await expect(
      seeded.resolveBooleanEvaluation("engineLocalCodeMode", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      seeded.resolveBooleanEvaluation("engineLocalWorkflowLookup", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      seeded.resolveBooleanEvaluation("engineLocalUndeclared", true)
    ).resolves.toMatchObject({ value: true, errorCode: "FLAG_NOT_FOUND" });
  });

  it("wraps a structural fake provider and injects a prebuilt client with useClient", async () => {
    const inner = {
      metadata: { name: "fake-sdk" },
      initialize: jest.fn(async () => undefined),
      resolveBooleanEvaluation: jest.fn(async () => ({
        value: true,
        reason: "STATIC" as const,
      })),
      resolveStringEvaluation: jest.fn(
        async (_key: string, defaultValue: string) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
      resolveNumberEvaluation: jest.fn(
        async (_key: string, defaultValue: number) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
      resolveObjectEvaluation: jest.fn(
        async <T,>(_key: string, defaultValue: T) => ({
          value: defaultValue,
          reason: "DEFAULT" as const,
        })
      ),
    };
    const wrapped = new OpenFeatureProvider(inner as any);
    expect(wrapped.metadata.name).toBe("fake-sdk");

    const engine = new FeatureFlagEngine({
      provider: wrapped,
      keys: ["sdk.flag"],
      domain: "sdk",
    });
    await engine.initialize();
    expect(inner.initialize).toHaveBeenCalled();

    FeatureFlagRuntime.useClient(engine);
    expect(FeatureFlagRuntime.client()).toBe(engine);
    expect(FeatureFlagRuntime.client().getBooleanValue("sdk.flag", false)).toBe(
      true
    );

    const prebuilt = {
      metadata: { domain: "prebuilt" },
      providerStatus: "READY",
      getBooleanValue: () => true,
      getBooleanDetails: (key: string) => ({
        flagKey: key,
        value: true,
        reason: "STATIC",
      }),
      getStringValue: () => "x",
      getStringDetails: (key: string) => ({
        flagKey: key,
        value: "x",
        reason: "STATIC",
      }),
      getNumberValue: () => 1,
      getNumberDetails: (key: string) => ({
        flagKey: key,
        value: 1,
        reason: "STATIC",
      }),
      getObjectValue: () => ({}),
      getObjectDetails: (key: string) => ({
        flagKey: key,
        value: {},
        reason: "STATIC",
      }),
      addHooks: () => undefined,
      addHandler: () => undefined,
      removeHandler: () => undefined,
      setContext: async () => undefined,
      close: async () => undefined,
    };

    expect(FeatureFlagRuntime.useClient(prebuilt as any)).toBe(prebuilt);
    expect(FeatureFlagRuntime.client()).toBe(prebuilt);
    expect(
      ruleMatches(
        FeatureFlagRuntime.client(),
        { features: ["anything"], match: "any" },
        {}
      )
    ).toBe(true);
  });
});

describe("FeatureFlagService backwards compatibility contract", () => {
  it("fails initialization closed when the default repository read throws", async () => {
    const failure = new Error("repository offline");
    const onRepositoryError = jest.fn();
    const service = new FeatureFlagService();

    await expect(
      service.initialize({
        reader: { read: async () => ({ featureAlpha: true }) } as any,
        repository: {
          select: () => {
            throw failure;
          },
        } as any,
        onRepositoryError,
      })
    ).rejects.toBeInstanceOf(InternalError);

    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(onRepositoryError).toHaveBeenCalledWith(failure);
    expect(() => service.isEnabled("featureAlpha")).toThrow(
      /PROVIDER_NOT_READY/
    );
  });
});
