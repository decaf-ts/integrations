import { jest } from "@jest/globals";
import {
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  InMemoryFeatureFlagProvider,
  ProviderEvents,
} from "../../src/feature-flags";

function providerReturningBoolean(value: boolean) {
  return {
    metadata: { name: "bool-provider" },
    async resolveBooleanEvaluation() {
      return { value, reason: "STATIC" as const };
    },
    async resolveStringEvaluation(_k: string, d: string) {
      return { value: d, reason: "DEFAULT" as const };
    },
    async resolveNumberEvaluation(_k: string, d: number) {
      return { value: d, reason: "DEFAULT" as const };
    },
    async resolveObjectEvaluation<T>(_k: string, d: T) {
      return { value: d, reason: "DEFAULT" as const };
    },
  };
}

describe("FeatureFlagEngine synchronous getters", () => {
  it("returns caller defaults with PROVIDER_NOT_READY before initialization and never throws", () => {
    const engine = new FeatureFlagEngine();
    expect(engine.providerStatus).toBe("NOT_READY");

    expect(engine.getBooleanValue("alpha", true)).toBe(true);
    expect(engine.getStringValue("alpha", "fallback")).toBe("fallback");
    expect(engine.getNumberValue("alpha", 9)).toBe(9);
    expect(engine.getObjectValue("alpha", { a: 1 })).toEqual({ a: 1 });

    expect(engine.getBooleanDetails("alpha", true).errorCode).toBe(
      "PROVIDER_NOT_READY"
    );
    expect(engine.getStringDetails("alpha", "fallback").errorCode).toBe(
      "PROVIDER_NOT_READY"
    );
    expect(engine.getNumberDetails("alpha", 9).errorCode).toBe(
      "PROVIDER_NOT_READY"
    );
    expect(engine.getObjectDetails("alpha", { a: 1 }).errorCode).toBe(
      "PROVIDER_NOT_READY"
    );
  });

  it("returns FLAG_NOT_FOUND for a missing key in a ready snapshot", async () => {
    const engine = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({ alpha: true }),
      keys: ["alpha"],
    });
    await engine.initialize();
    expect(engine.providerStatus).toBe("READY");

    const details = engine.getBooleanDetails("missing", true);
    expect(details.value).toBe(true);
    expect(details.errorCode).toBe("FLAG_NOT_FOUND");
  });

  it("serves string, number and object typed getters from one snapshot", async () => {
    const engine = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({
        flag: true,
        label: "hello",
        count: 3,
        config: { nested: true },
      }),
      keys: ["flag", "label", "count", "config"],
    });
    await engine.initialize();

    expect(engine.getBooleanValue("flag", false)).toBe(true);
    expect(engine.getStringValue("label", "")).toBe("hello");
    expect(engine.getNumberValue("count", 0)).toBe(3);
    expect(engine.getObjectValue("config", {})).toEqual({ nested: true });

    // wrong typed getter -> default with TYPE_MISMATCH
    expect(engine.getStringValue("flag", "fallback")).toBe("fallback");
    expect(engine.getStringDetails("flag", "fallback").errorCode).toBe(
      "TYPE_MISMATCH"
    );
  });

  it("reflects a provider error as the caller default", async () => {
    const engine = new FeatureFlagEngine({
      provider: {
        metadata: { name: "exploding" },
        async resolveBooleanEvaluation() {
          throw new Error("boom");
        },
        async resolveStringEvaluation() {
          throw new Error("boom");
        },
        async resolveNumberEvaluation() {
          throw new Error("boom");
        },
        async resolveObjectEvaluation() {
          throw new Error("boom");
        },
      },
      keys: ["alpha"],
    });
    await engine.initialize();

    const details = engine.getBooleanDetails("alpha", false);
    expect(details.value).toBe(false);
    expect(details.errorCode).toBe("GENERAL");
  });
});

describe("FeatureFlagEngine lifecycle", () => {
  it("preloads registered keys from the synchronous environment provider", async () => {
    const provider = new EnvironmentFeatureFlagProvider({
      registry: { alpha: true, late: { enabled: true } },
    });
    const engine = new FeatureFlagEngine({ provider, keys: ["alpha"] });
    await engine.initialize();

    expect(engine.getBooleanValue("late", false)).toBe(false);
    engine.register("late");
    expect(engine.registeredKeys()).toContain("late");
    expect(engine.getBooleanValue("late", false)).toBe(true);
  });

  it("re-evaluates on setContext and exposes the current context", async () => {
    const provider = {
      metadata: { name: "contextual" },
      async resolveBooleanEvaluation(_key: string, _d: boolean, context: any) {
        return { value: context?.targetingKey === "u1", reason: "TARGETING_MATCH" as const };
      },
      async resolveStringEvaluation(_k: string, d: string) {
        return { value: d, reason: "DEFAULT" as const };
      },
      async resolveNumberEvaluation(_k: string, d: number) {
        return { value: d, reason: "DEFAULT" as const };
      },
      async resolveObjectEvaluation<T>(_k: string, d: T) {
        return { value: d, reason: "DEFAULT" as const };
      },
    };
    const engine = new FeatureFlagEngine({ provider: provider as any, keys: ["alpha"] });
    await engine.initialize({ targetingKey: "u2" });
    expect(engine.currentContext).toEqual({ targetingKey: "u2" });
    expect(engine.getBooleanValue("alpha", false)).toBe(false);

    await engine.setContext({ targetingKey: "u1" });
    expect(engine.currentContext).toEqual({ targetingKey: "u1" });
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
  });

  it("swaps snapshots atomically so a concurrent read never sees a half build", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const provider = {
      metadata: { name: "controlled" },
      resolveBooleanEvaluation: async () => ({ value: true, reason: "STATIC" as const }),
      async resolveEvaluation() {
        calls += 1;
        if (calls === 1) return { value: true, reason: "STATIC" as const };
        return new Promise((resolve) => {
          release = () => resolve({ value: false, reason: "STATIC" as const });
        });
      },
      async resolveStringEvaluation(_k: string, d: string) {
        return { value: d, reason: "DEFAULT" as const };
      },
      async resolveNumberEvaluation(_k: string, d: number) {
        return { value: d, reason: "DEFAULT" as const };
      },
      async resolveObjectEvaluation<T>(_k: string, d: T) {
        return { value: d, reason: "DEFAULT" as const };
      },
    };
    const engine = new FeatureFlagEngine({ provider: provider as any, keys: ["alpha"] });
    await engine.initialize();
    expect(engine.getBooleanValue("alpha", true)).toBe(true);

    const refresh = engine.refresh();
    // while refresh is blocked, the previous complete snapshot is still served
    expect(engine.getBooleanValue("alpha", true)).toBe(true);
    release?.();
    await refresh;
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
  });

  it("emits provider lifecycle events and closes back to NOT_READY", async () => {
    const engine = new FeatureFlagEngine({
      provider: providerReturningBoolean(true) as any,
      keys: ["alpha"],
    });
    const ready = jest.fn();
    const error = jest.fn();
    engine.addHandler(ProviderEvents.PROVIDER_READY, ready);
    engine.addHandler(ProviderEvents.PROVIDER_ERROR, error);

    await engine.initialize();
    expect(ready).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(engine.providerStatus).toBe("READY");

    await engine.close();
    expect(engine.providerStatus).toBe("NOT_READY");
    expect(engine.getBooleanValue("alpha", true)).toBe(true);
  });

  it("exposes flagKey and the current snapshot map", async () => {
    const engine = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({ alpha: true }),
      keys: ["alpha"],
    });
    await engine.initialize();
    const snapshot = engine.snapshot();
    expect(snapshot.alpha).toMatchObject({ flagKey: "alpha", value: true });
    expect(engine.getBooleanDetails("alpha", false).flagKey).toBe("alpha");
  });
});
