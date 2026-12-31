/**
 * @module integrations/tests/integration/feature-flags-providers
 * @summary Provider composition, manifest, noop and environment coverage.
 * @description Exercises the real provider stack used end to end against the
 * G7 weak files: `CompositeFeatureFlagProvider`, `composition.ts`
 * (`ProviderDelegate`/`gatedProvider`), `NoopProvider`,
 * `EngineManifestFeatureFlagProvider`, and `environment.ts`.
 */
import { describe, expect, it, jest } from "@jest/globals";
import {
  AccessGateProvider,
  AccountGateProvider,
  AuthGateProvider,
  CompositeFeatureFlagProvider,
  EngineManifestFeatureFlagProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  FEATURE_FLAG_ENV_PREFIX,
  FEATURE_FLAG_ENV_ROOT,
  FeatureFlagEnvironment,
  hasFeatureFlagInEnvironment,
  loadFeatureFlagsFromEnvironment,
  NoopProvider,
  PrerequisiteGateProvider,
  resolveFeatureFlagFromEnvironment,
  RolloutGateProvider,
  type EvaluationContext,
  type FeatureFlagProvider,
  type JsonValue,
  type ResolutionDetails,
} from "../../src/feature-flags";
import {
  gatedProvider,
  ProviderDelegate,
} from "../../src/feature-flags/providers/composition";

type RawProvider = FeatureFlagProvider & {
  resolveEvaluation(
    key: string,
    context: EvaluationContext
  ): Promise<ResolutionDetails<unknown>>;
};

describe("CompositeFeatureFlagProvider", () => {
  it("reports composite metadata and empty-list fail-closed defaults", async () => {
    const empty = new CompositeFeatureFlagProvider();
    expect(empty.metadata).toEqual({ name: "decaf-composite()" });

    await expect(
      empty.resolveBooleanEvaluation("missing", true)
    ).resolves.toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      empty.resolveStringEvaluation("missing", "fallback")
    ).resolves.toMatchObject({
      value: "fallback",
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      empty.resolveNumberEvaluation("missing", 9)
    ).resolves.toMatchObject({
      value: 9,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      empty.resolveObjectEvaluation("missing", { fallback: true })
    ).resolves.toMatchObject({
      value: { fallback: true },
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(empty.resolveEvaluation("missing")).resolves.toMatchObject({
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(empty.snapshot()).resolves.toEqual({});
    await expect(empty.initialize()).resolves.toBeUndefined();
    await expect(empty.shutdown()).resolves.toBeUndefined();
    await expect(empty.onContextChanged({}, {})).resolves.toBeUndefined();
  });

  it("resolves left-to-right precedence, including an explicit false, for every evaluation type", async () => {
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
    expect(composite.metadata).toEqual({
      name: "decaf-composite(decaf-environment,decaf-environment)",
    });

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
      composite.resolveObjectEvaluation("config", { a: 9 })
    ).resolves.toMatchObject({ value: { a: 1 } });
    await expect(composite.resolveEvaluation("flag")).resolves.toMatchObject({
      value: false,
      reason: "STATIC",
    });
  });

  it("skips FLAG_NOT_FOUND, ERROR-miss and throwing providers and falls through", async () => {
    const notFound = new NoopProvider();
    const errorMiss: RawProvider = {
      metadata: { name: "error-miss" },
      async resolveBooleanEvaluation() {
        return { value: undefined as any, reason: "ERROR" };
      },
      async resolveStringEvaluation() {
        return { value: undefined as any, reason: "ERROR" };
      },
      async resolveNumberEvaluation() {
        return { value: undefined as any, reason: "ERROR" };
      },
      async resolveObjectEvaluation() {
        return { value: undefined as any, reason: "ERROR" };
      },
      async resolveEvaluation() {
        return { value: undefined, reason: "ERROR" };
      },
    };
    const throwingAll: RawProvider = {
      metadata: { name: "throwing-all" },
      async resolveBooleanEvaluation() {
        throw new Error("boolean exploded");
      },
      async resolveStringEvaluation() {
        throw new Error("string exploded");
      },
      async resolveNumberEvaluation() {
        throw new Error("number exploded");
      },
      async resolveObjectEvaluation() {
        throw new Error("object exploded");
      },
      async resolveEvaluation() {
        throw new Error("raw exploded");
      },
    };
    const fallback = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: true,
        label: "ok",
        count: 3,
        config: { ok: true },
      },
    });
    const composite = new CompositeFeatureFlagProvider([
      notFound,
      errorMiss,
      throwingAll,
      fallback,
    ]);

    await expect(
      composite.resolveBooleanEvaluation("flag", false)
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });
    await expect(
      composite.resolveStringEvaluation("label", "fallback")
    ).resolves.toMatchObject({ value: "ok" });
    await expect(
      composite.resolveNumberEvaluation("count", 0)
    ).resolves.toMatchObject({ value: 3 });
    await expect(
      composite.resolveObjectEvaluation("config", {})
    ).resolves.toMatchObject({ value: { ok: true } });
    await expect(composite.resolveEvaluation("flag")).resolves.toMatchObject({
      value: true,
      reason: "STATIC",
    });

    const allMiss = new CompositeFeatureFlagProvider([
      notFound,
      errorMiss,
      throwingAll,
    ]);
    await expect(
      allMiss.resolveBooleanEvaluation("absent", true)
    ).resolves.toEqual({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      allMiss.resolveStringEvaluation("absent", "fallback")
    ).resolves.toEqual({
      value: "fallback",
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      allMiss.resolveNumberEvaluation("absent", 4)
    ).resolves.toEqual({
      value: 4,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      allMiss.resolveObjectEvaluation("absent", { a: 1 })
    ).resolves.toEqual({
      value: { a: 1 },
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(allMiss.resolveEvaluation("absent")).resolves.toEqual({
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
  });

  it("falls back to resolveObjectEvaluation for providers without resolveEvaluation", async () => {
    const noRaw: FeatureFlagProvider = {
      metadata: { name: "no-raw" },
      async resolveBooleanEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveStringEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveNumberEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveObjectEvaluation(key, _defaultValue) {
        return { value: { key, ok: true } as any, reason: "STATIC" };
      },
    };
    const composite = new CompositeFeatureFlagProvider([noRaw]);
    await expect(composite.resolveEvaluation("config")).resolves.toEqual({
      value: { key: "config", ok: true },
      reason: "STATIC",
    });
  });

  it("merges snapshots with earlier providers winning and forwards lifecycle in order", async () => {
    const calls: string[] = [];
    const lifecycleProvider = (name: string, registry: Record<string, unknown>) => {
      const provider = new EnvironmentFeatureFlagProvider({ registry });
      const snapshot = provider.snapshot();
      return Object.assign(provider, {
        snapshot: () => snapshot,
        initialize: async () => {
          calls.push(`init:${name}`);
        },
        shutdown: async () => {
          calls.push(`shutdown:${name}`);
        },
        onContextChanged: async () => {
          calls.push(`context:${name}`);
        },
      });
    };
    const first = lifecycleProvider("first", { a: true });
    const second = lifecycleProvider("second", { b: true });
    const noSnapshot = new NoopProvider();
    const composite = new CompositeFeatureFlagProvider([
      first,
      noSnapshot,
      second,
    ]);

    const snapshot = await composite.snapshot();
    expect(snapshot.a).toMatchObject({ value: true, reason: "STATIC" });
    expect(snapshot.b).toMatchObject({ value: true, reason: "STATIC" });

    const firstOnly = new CompositeFeatureFlagProvider([
      new EnvironmentFeatureFlagProvider({
        registry: { shared: "first" },
      }),
      new EnvironmentFeatureFlagProvider({
        registry: { shared: "second", extra: true },
      }),
    ]);
    const merged = await firstOnly.snapshot();
    expect(merged.shared.value).toBe("first");
    expect(merged.extra.value).toBe(true);

    calls.length = 0;
    await composite.initialize({ targetingKey: "u1" }, "domain");
    await composite.onContextChanged({}, { targetingKey: "u2" });
    await composite.shutdown();
    expect(calls).toEqual([
      "init:first",
      "init:second",
      "context:first",
      "context:second",
      "shutdown:second",
      "shutdown:first",
    ]);
  });
});

describe("composition.ts ProviderDelegate and gatedProvider", () => {
  it("ProviderDelegate forwards metadata, all evaluations and lifecycle calls", async () => {
    class TestDelegate extends ProviderDelegate {
      constructor(inner: FeatureFlagProvider) {
        super(inner);
      }
    }
    const events: string[] = [];
    const inner: RawProvider = {
      metadata: { name: "inner-provider" },
      async initialize(context, domain) {
        events.push(`initialize:${context?.targetingKey}:${domain}`);
      },
      async shutdown() {
        events.push("shutdown");
      },
      async onContextChanged(oldContext, newContext) {
        events.push(`context:${oldContext.targetingKey}->${newContext.targetingKey}`);
      },
      async resolveBooleanEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveStringEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveNumberEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveObjectEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveEvaluation() {
        return { value: "raw", reason: "STATIC" };
      },
    };
    const delegate = new TestDelegate(inner);
    expect(delegate.metadata).toEqual({ name: "inner-provider" });
    await expect(
      delegate.resolveBooleanEvaluation("k", true)
    ).resolves.toMatchObject({ value: true, reason: "DEFAULT" });
    await expect(
      delegate.resolveStringEvaluation("k", "s")
    ).resolves.toMatchObject({ value: "s" });
    await expect(
      delegate.resolveNumberEvaluation("k", 5)
    ).resolves.toMatchObject({ value: 5 });
    await expect(
      delegate.resolveObjectEvaluation("k", { a: 1 })
    ).resolves.toMatchObject({ value: { a: 1 } });
    await expect(delegate.resolveEvaluation("k", {})).resolves.toMatchObject({
      value: "raw",
      reason: "STATIC",
    });
    await delegate.initialize({ targetingKey: "u1" }, "domain");
    await delegate.onContextChanged(
      { targetingKey: "u1" },
      { targetingKey: "u2" }
    );
    await delegate.shutdown();
    expect(events).toEqual([
      "initialize:u1:domain",
      "context:u1->u2",
      "shutdown",
    ]);
  });

  it("ProviderDelegate falls back to inner boolean evaluation when resolveEvaluation is absent", async () => {
    const booleanCalls: any[] = [];
    const inner: FeatureFlagProvider = {
      metadata: { name: "no-raw-delegate" },
      async resolveBooleanEvaluation(key, defaultValue, context) {
        booleanCalls.push([key, defaultValue, context]);
        return { value: true, reason: "STATIC" };
      },
      async resolveStringEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveNumberEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
      async resolveObjectEvaluation(_key, defaultValue) {
        return { value: defaultValue, reason: "DEFAULT" };
      },
    };
    class TestDelegate extends ProviderDelegate {
      constructor(provider: FeatureFlagProvider) {
        super(provider);
      }
    }
    const delegate = new TestDelegate(inner);
    const context = { targetingKey: "delegate" };
    await expect(delegate.resolveEvaluation("flag", context)).resolves.toEqual({
      value: true,
      reason: "STATIC",
    });
    expect(booleanCalls).toEqual([["flag", false, context]]);
  });

  it("gatedProvider allows, denies with DISABLED defaults, and bypasses error/falsy details", async () => {
    const base = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: true,
        label: "hello",
        count: 5,
        config: { a: 1 },
        falsy: false,
        empty: "",
        zero: 0,
      },
    });
    const gateCalls: Array<Record<string, unknown>> = [];
    const gate = (decision: boolean) => async (
      key: string,
      context: EvaluationContext,
      details: ResolutionDetails<unknown>
    ) => {
      gateCalls.push({ key, context, details });
      return decision;
    };

    const allowed = gatedProvider(
      "allowed-gate",
      base,
      gate(true)
    );
    expect(allowed.metadata).toEqual({ name: "allowed-gate" });
    await expect(
      allowed.resolveBooleanEvaluation("flag", false, { targetingKey: "u1" })
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });
    await expect(
      allowed.resolveStringEvaluation("label", "fallback")
    ).resolves.toMatchObject({ value: "hello" });
    await expect(
      allowed.resolveNumberEvaluation("count", 0)
    ).resolves.toMatchObject({ value: 5 });
    await expect(
      allowed.resolveObjectEvaluation("config", {})
    ).resolves.toMatchObject({ value: { a: 1 } });
    await expect(allowed.resolveEvaluation("flag", {})).resolves.toMatchObject({
      value: true,
      reason: "STATIC",
    });

    gateCalls.length = 0;
    // Error-code details pass through untouched without invoking the gate.
    await expect(
      allowed.resolveBooleanEvaluation("missing", true)
    ).resolves.toMatchObject({ errorCode: "FLAG_NOT_FOUND", value: true });
    await expect(
      allowed.resolveStringEvaluation("missing", "d")
    ).resolves.toMatchObject({ errorCode: "FLAG_NOT_FOUND", value: "d" });
    await expect(
      allowed.resolveNumberEvaluation("missing", 3)
    ).resolves.toMatchObject({ errorCode: "FLAG_NOT_FOUND", value: 3 });
    await expect(
      allowed.resolveObjectEvaluation("missing", { d: 1 })
    ).resolves.toMatchObject({ errorCode: "FLAG_NOT_FOUND", value: { d: 1 } });
    await expect(allowed.resolveEvaluation("missing", {})).resolves.toMatchObject(
      { errorCode: "FLAG_NOT_FOUND", value: undefined }
    );
    // Falsy enabled values are returned as-is and never gated.
    await expect(allowed.resolveBooleanEvaluation("falsy", true)).resolves.toMatchObject(
      { value: false, reason: "STATIC" }
    );
    await expect(allowed.resolveStringEvaluation("empty", "d")).resolves.toMatchObject(
      { value: "", reason: "STATIC" }
    );
    await expect(allowed.resolveNumberEvaluation("zero", 9)).resolves.toMatchObject(
      { value: 0, reason: "STATIC" }
    );
    expect(gateCalls).toHaveLength(0);

    const denied = gatedProvider(
      "denied-gate",
      base,
      gate(false)
    );
    await expect(
      denied.resolveBooleanEvaluation("flag", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "DISABLED",
    });
    await expect(
      denied.resolveStringEvaluation("label", "fallback")
    ).resolves.toMatchObject({ value: "fallback", reason: "DISABLED" });
    await expect(
      denied.resolveNumberEvaluation("count", 9)
    ).resolves.toMatchObject({ value: 9, reason: "DISABLED" });
    await expect(
      denied.resolveObjectEvaluation("config", { fallback: true })
    ).resolves.toMatchObject({
      value: { fallback: true },
      reason: "DISABLED",
    });
    await expect(denied.resolveEvaluation("flag", {})).resolves.toMatchObject({
      value: undefined,
      reason: "DISABLED",
    });

    const throwingGate = gatedProvider("throwing-gate", base, () => {
      throw new Error("gate exploded");
    });
    await expect(
      throwingGate.resolveBooleanEvaluation("flag", false)
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });

  it("gatedProvider forwards lifecycle/track and supports a base without resolveEvaluation", async () => {
    const events: string[] = [];
    const base = {
      metadata: { name: "base" },
      runsOn: "server" as const,
      domainScoped: true,
      initialize: async (context?: EvaluationContext, domain?: string) => {
        events.push(`init:${context?.targetingKey}:${domain}`);
      },
      shutdown: async () => {
        events.push("shutdown");
      },
      onContextChanged: async (
        oldContext: EvaluationContext,
        newContext: EvaluationContext
      ) => {
        events.push(`context:${oldContext.targetingKey}->${newContext.targetingKey}`);
      },
      track: (name: string, _context: EvaluationContext, details: Record<string, JsonValue>) => {
        events.push(`track:${name}:${JSON.stringify(details)}`);
      },
      resolveBooleanEvaluation: async (
        _key: string,
        _defaultValue: boolean
      ) => ({
        value: true,
        reason: "STATIC" as const,
      }),
      resolveStringEvaluation: async (
        _key: string,
        defaultValue: string
      ) => ({ value: defaultValue, reason: "DEFAULT" as const }),
      resolveNumberEvaluation: async (
        _key: string,
        defaultValue: number
      ) => ({ value: defaultValue, reason: "DEFAULT" as const }),
      resolveObjectEvaluation: async <T extends JsonValue>(
        _key: string,
        defaultValue: T
      ) => ({ value: defaultValue, reason: "DEFAULT" as const }),
    };
    const provider = gatedProvider("wrapped", base, () => true);
    expect(provider.metadata).toEqual({ name: "wrapped" });
    expect(provider.runsOn).toBe("server");
    expect(provider.domainScoped).toBe(true);
    await provider.initialize({ targetingKey: "u1" }, "domain");
    await provider.onContextChanged(
      { targetingKey: "u1" },
      { targetingKey: "u2" }
    );
    provider.track("exposure", { targetingKey: "u1" }, { variant: "a" });
    await provider.shutdown();
    await expect(provider.resolveEvaluation("flag", {})).resolves.toEqual({
      value: true,
      reason: "STATIC",
    });
    expect(events).toEqual([
      "init:u1:domain",
      "context:u1->u2",
      'track:exposure:{"variant":"a"}',
      "shutdown",
    ]);
  });

  it("composes gate ordering inner-to-outer and short-circuits on the inner denial", async () => {
    const base = new EnvironmentFeatureFlagProvider({
      registry: { alpha: true },
    });
    const order: string[] = [];
    const inner = gatedProvider("inner", base, async () => {
      order.push("inner");
      return true;
    });
    const outer = gatedProvider("outer", inner, async (key, _context, details) => {
      order.push(`outer:${key}:${String(details.value)}`);
      return true;
    });
    await expect(outer.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject(
      { value: true, reason: "STATIC" }
    );
    expect(order).toEqual(["inner", "outer:alpha:true"]);

    order.length = 0;
    const denyingInner = gatedProvider("deny-inner", base, async () => {
      order.push("deny-inner");
      return false;
    });
    const outerAfterDeny = gatedProvider("outer-after-deny", denyingInner, async () => {
      order.push("should-not-run");
      return true;
    });
    await expect(
      outerAfterDeny.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
    expect(order).toEqual(["deny-inner"]);
  });

  it("composes concrete gate providers in order (Access > Auth > Account > Prerequisite > Rollout)", async () => {
    const base = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: true,
        prerequisite: true,
        roll: true,
        account: true,
      },
    });
    const access = {
      isGranted: jest.fn(async () => true),
    };
    const provider = new AccessGateProvider(
      new AuthGateProvider(
        new AccountGateProvider(
          new PrerequisiteGateProvider(
            new RolloutGateProvider(base, {
              roll: { percentage: 100, salt: "roll" },
            }),
            { prerequisites: { flag: ["prerequisite"] } }
          ),
          { rules: { account: { plans: ["pro"] } } }
        ),
        { rules: { flag: { roles: ["admin"] } } }
      ),
      access
    );

    expect(provider.metadata).toEqual({ name: "decaf-access-gate" });
    const context: EvaluationContext = {
      targetingKey: "u1",
      user: { id: "u1", roles: ["admin"] },
      account: { plan: "pro", id: "a1" },
    };
    await expect(
      provider.resolveBooleanEvaluation("flag", false, context)
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });
    expect(access.isGranted).toHaveBeenCalledWith("flag", {
      subjectType: "user",
      subjectKey: "u1",
      context,
    });
    await expect(
      provider.resolveBooleanEvaluation("account", false, context)
    ).resolves.toMatchObject({ value: true });
    await expect(
      provider.resolveBooleanEvaluation("roll", false, context)
    ).resolves.toMatchObject({ value: true });

    // Missing subject fails closed at the access gate.
    await expect(
      provider.resolveBooleanEvaluation("flag", false, {
        user: { roles: ["admin"] },
        account: { plan: "pro" },
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });

  it("covers AuthGate role/claim rules, AccountGate config, Prerequisite cycles and Rollout determinism", async () => {
    const base = new EnvironmentFeatureFlagProvider({
      registry: {
        flag: true,
        prerequisite: true,
        cycleA: true,
        cycleB: true,
        rollout: true,
      },
    });
    const auth = new AuthGateProvider(base, {
      rules: {
        flag: {
          roles: ["admin", "editor"],
          claims: { tier: ["pro", "enterprise"] },
          match: "all",
        },
      },
    });
    await expect(
      auth.resolveBooleanEvaluation("flag", false, {
        user: { roles: ["admin", "editor"], tier: "enterprise" } as any,
      })
    ).resolves.toMatchObject({ value: true });
    await expect(
      auth.resolveBooleanEvaluation("flag", false, {
        user: { roles: ["admin", "editor"], tier: "free" } as any,
        claims: { tier: "pro" },
      })
    ).resolves.toMatchObject({ value: true });
    await expect(
      auth.resolveBooleanEvaluation("flag", false, {
        user: { roles: ["admin", "editor"], tier: "free" } as any,
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
    await expect(
      auth.resolveBooleanEvaluation("flag", false, {
        user: { roles: ["viewer"], tier: "enterprise" } as any,
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });

    const account = new AccountGateProvider(base, {
      rules: {
        flag: {
          plans: ["pro"],
          config: { region: ["eu", "us"], seats: 5 },
        },
      },
    });
    await expect(
      account.resolveBooleanEvaluation("flag", false, {
        account: { plan: "pro", config: { region: "eu", seats: 5 } },
      })
    ).resolves.toMatchObject({ value: true });
    await expect(
      account.resolveBooleanEvaluation("flag", false, {
        account: { plan: "pro", config: { region: "ap", seats: 5 } },
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
    await expect(
      account.resolveBooleanEvaluation("flag", false, { account: { plan: "free" } })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });

    const prerequisites = new PrerequisiteGateProvider(base, {
      prerequisites: {
        flag: ["prerequisite"],
        cycleA: ["cycleB"],
        cycleB: ["cycleA"],
      },
    });
    await expect(
      prerequisites.resolveBooleanEvaluation("flag", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      prerequisites.resolveBooleanEvaluation("cycleA", false)
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });

    const rollout = new RolloutGateProvider(base, {
      rollouts: {
        rollout: { percentage: 50, salt: "stable" },
      },
    });
    const decisions = new Set<boolean>();
    for (let i = 0; i < 50; i += 1) {
      const first = await rollout.resolveBooleanEvaluation("rollout", false, {
        targetingKey: `user-${i}`,
      });
      const second = await rollout.resolveBooleanEvaluation("rollout", false, {
        targetingKey: `user-${i}`,
      });
      expect(second.value).toBe(first.value);
      decisions.add(first.value);
    }
    expect(decisions.has(true)).toBe(true);
    expect(decisions.has(false)).toBe(true);
    await expect(
      rollout.resolveBooleanEvaluation("rollout", false, {})
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });
});

describe("NoopProvider", () => {
  it("returns caller defaults and FLAG_NOT_FOUND for all five resolve methods", async () => {
    const provider = new NoopProvider();
    expect(provider.metadata).toEqual({ name: "decaf-noop" });

    await expect(
      provider.resolveBooleanEvaluation("any", true)
    ).resolves.toEqual({
      value: true,
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveBooleanEvaluation("any", false)
    ).resolves.toEqual({
      value: false,
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveStringEvaluation("any", "fallback")
    ).resolves.toEqual({
      value: "fallback",
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveNumberEvaluation("any", 42)
    ).resolves.toEqual({
      value: 42,
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveObjectEvaluation("any", { fallback: true })
    ).resolves.toEqual({
      value: { fallback: true },
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveEvaluation("any", { targetingKey: "u1" })
    ).resolves.toEqual({
      value: undefined,
      reason: "DEFAULT",
      errorCode: "FLAG_NOT_FOUND",
    });
  });
});

describe("EngineManifestFeatureFlagProvider", () => {
  it("supports array, features, flags, scalar and mixed manifests", async () => {
    const fromArray = new EngineManifestFeatureFlagProvider([
      "alpha",
      "beta",
    ]);
    expect(fromArray.metadata).toEqual({ name: "decaf-engine-manifest" });
    await expect(
      fromArray.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });
    await expect(
      fromArray.resolveBooleanEvaluation("beta", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromArray.resolveBooleanEvaluation("missing", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });

    const fromFeatures = new EngineManifestFeatureFlagProvider({
      features: ["featureA", "featureB"],
    });
    await expect(
      fromFeatures.resolveBooleanEvaluation("featureA", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromFeatures.resolveEvaluation("featureB")
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });

    const fromFlags = new EngineManifestFeatureFlagProvider({
      flags: {
        boolFlag: true,
        disabledFlag: false,
        stringFlag: { value: "hello" },
        numberFlag: { value: 42 },
        objectFlag: { enabled: true, levels: [1, 2] },
      },
    });
    await expect(
      fromFlags.resolveBooleanEvaluation("boolFlag", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromFlags.resolveBooleanEvaluation("disabledFlag", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      fromFlags.resolveStringEvaluation("stringFlag", "fallback")
    ).resolves.toMatchObject({ value: "hello" });
    await expect(
      fromFlags.resolveNumberEvaluation("numberFlag", 0)
    ).resolves.toMatchObject({ value: 42 });
    await expect(
      fromFlags.resolveObjectEvaluation("objectFlag", {})
    ).resolves.toMatchObject({
      value: { enabled: true, levels: [1, 2] },
    });
    await expect(
      fromFlags.resolveEvaluation("objectFlag")
    ).resolves.toEqual({
      value: { enabled: true, levels: [1, 2] },
      reason: "STATIC",
    });
    await expect(
      fromFlags.resolveEvaluation("boolFlag")
    ).resolves.toEqual({ value: true, reason: "STATIC" });

    const fromScalars = new EngineManifestFeatureFlagProvider({
      scalarTrue: true,
      scalarFalse: false,
      scalarString: "presence",
      scalarNumber: 7,
      scalarObject: { a: 1 },
    });
    await expect(
      fromScalars.resolveBooleanEvaluation("scalarTrue", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromScalars.resolveBooleanEvaluation("scalarFalse", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      fromScalars.resolveBooleanEvaluation("scalarString", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromScalars.resolveBooleanEvaluation("scalarNumber", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      fromScalars.resolveObjectEvaluation("scalarObject", {})
    ).resolves.toMatchObject({ value: { a: 1 } });

    const mixed = new EngineManifestFeatureFlagProvider({
      features: ["fromFeatures"],
      flags: { fromFlags: false },
      extraScalar: true,
    });
    await expect(
      mixed.resolveBooleanEvaluation("fromFeatures", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      mixed.resolveBooleanEvaluation("fromFlags", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      mixed.resolveBooleanEvaluation("extraScalar", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
  });

  it("fails closed for undeclared keys across every evaluation type and integrates with the engine", async () => {
    const provider = new EngineManifestFeatureFlagProvider({
      flags: {
        boolFlag: true,
        disabledFlag: false,
        stringFlag: { value: "hello" },
        numberFlag: { value: 42 },
        objectFlag: { enabled: true, levels: [1, 2] },
      },
    });
    await expect(
      provider.resolveBooleanEvaluation("missing", true)
    ).resolves.toEqual({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveStringEvaluation("missing", "fallback")
    ).resolves.toEqual({
      value: "fallback",
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveNumberEvaluation("missing", 9)
    ).resolves.toEqual({
      value: 9,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      provider.resolveObjectEvaluation("missing", { fallback: true })
    ).resolves.toEqual({
      value: { fallback: true },
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(provider.resolveEvaluation("missing")).resolves.toEqual({
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });

    const engine = new FeatureFlagEngine({
      provider,
      keys: [
        "boolFlag",
        "disabledFlag",
        "stringFlag",
        "numberFlag",
        "objectFlag",
        "missing",
      ],
    });
    await engine.initialize();
    expect(engine.getBooleanDetails("boolFlag", false)).toMatchObject({
      value: true,
      reason: "STATIC",
    });
    expect(engine.getBooleanDetails("disabledFlag", true)).toMatchObject({
      value: false,
      reason: "STATIC",
    });
    expect(engine.getStringValue("stringFlag", "fallback")).toBe("hello");
    expect(engine.getObjectValue("objectFlag", {})).toEqual({
      enabled: true,
      levels: [1, 2],
    });
    expect(engine.getBooleanDetails("missing", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    expect(engine.getBooleanValue("missing", false)).toBe(false);
    expect(engine.snapshot().missing).toMatchObject({
      flagKey: "missing",
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await engine.close();
  });
});

describe("environment.ts helpers", () => {
  it("uses the default FeatureFlagEnvironment source and returns empty helpers", async () => {
    expect(FEATURE_FLAG_ENV_ROOT).toBe("featureFlag");
    expect(FEATURE_FLAG_ENV_PREFIX).toBe("FEATURE_FLAG");
    expect(FeatureFlagEnvironment).toBeDefined();

    const registry = await loadFeatureFlagsFromEnvironment();
    expect(registry).toEqual({});
    await expect(
      resolveFeatureFlagFromEnvironment("anything")
    ).resolves.toBeUndefined();
    await expect(
      hasFeatureFlagInEnvironment("anything")
    ).resolves.toBe(false);
  });

  it("normalizes injected sources and resolves aliases for every value type", async () => {
    const source = {
      featureFlag: {
        FEATURE_ALPHA: true,
        feature_false: false,
        stringFlag: "hello",
        numberFlag: 42,
        zeroFlag: 0,
        emptyFlag: "",
        objectFlag: {
          enabled: true,
          rollout_percent: "25",
          nested_flag: { sample_value: "hello", list: "[1,2]" },
        },
        stringBool: "true",
        stringFalse: "false",
        jsonObject: '{"a":1,"b":"two"}',
      },
    };

    const registry = await loadFeatureFlagsFromEnvironment(source as any);
    expect(registry).toEqual({
      featureAlpha: true,
      featureFalse: false,
      stringFlag: "hello",
      numberFlag: 42,
      zeroFlag: 0,
      emptyFlag: "",
      objectFlag: {
        enabled: true,
        rolloutPercent: 25,
        nestedFlag: { sampleValue: "hello", list: [1, 2] },
      },
      stringBool: true,
      stringFalse: false,
      jsonObject: { a: 1, b: "two" },
    });

    await expect(
      resolveFeatureFlagFromEnvironment("FEATURE_ALPHA", source as any)
    ).resolves.toBe(true);
    await expect(
      resolveFeatureFlagFromEnvironment("feature_alpha", source as any)
    ).resolves.toBe(true);
    await expect(
      resolveFeatureFlagFromEnvironment("featureFalse", source as any)
    ).resolves.toBe(false);
    await expect(
      resolveFeatureFlagFromEnvironment("stringFlag", source as any)
    ).resolves.toBe("hello");
    await expect(
      resolveFeatureFlagFromEnvironment("numberFlag", source as any)
    ).resolves.toBe(42);
    await expect(
      resolveFeatureFlagFromEnvironment("zeroFlag", source as any)
    ).resolves.toBe(0);
    await expect(
      resolveFeatureFlagFromEnvironment("emptyFlag", source as any)
    ).resolves.toBe("");
    await expect(
      resolveFeatureFlagFromEnvironment("objectFlag", source as any)
    ).resolves.toEqual({
      enabled: true,
      rolloutPercent: 25,
      nestedFlag: { sampleValue: "hello", list: [1, 2] },
    });
    await expect(
      resolveFeatureFlagFromEnvironment("missingFlag", source as any)
    ).resolves.toBeUndefined();

    await expect(
      hasFeatureFlagInEnvironment("FEATURE_ALPHA", source as any)
    ).resolves.toBe(true);
    await expect(
      hasFeatureFlagInEnvironment("objectFlag", source as any)
    ).resolves.toBe(true);
    // hasFeatureFlagInEnvironment is a truthiness check today.
    await expect(
      hasFeatureFlagInEnvironment("featureFalse", source as any)
    ).resolves.toBe(false);
    await expect(
      hasFeatureFlagInEnvironment("zeroFlag", source as any)
    ).resolves.toBe(false);
    await expect(
      hasFeatureFlagInEnvironment("emptyFlag", source as any)
    ).resolves.toBe(false);
    await expect(
      hasFeatureFlagInEnvironment("missingFlag", source as any)
    ).resolves.toBe(false);
  });

  it("handles an injected source without a featureFlag object", async () => {
    await expect(
      loadFeatureFlagsFromEnvironment({} as any)
    ).resolves.toEqual({});
    await expect(
      resolveFeatureFlagFromEnvironment("alpha", {} as any)
    ).resolves.toBeUndefined();
    await expect(
      hasFeatureFlagInEnvironment("alpha", {} as any)
    ).resolves.toBe(false);
  });
});
