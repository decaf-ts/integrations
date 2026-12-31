import { jest } from "@jest/globals";
import {
  getRouteGateEvaluator as getExpressRouteGateEvaluator,
  setRouteGateEvaluator as setExpressRouteGateEvaluator,
} from "@decaf-ts/for-express";
import { FeatureFlagEngine } from "../../src/feature-flags/engine/FeatureFlagEngine";
import { FeatureFlagRuntime } from "../../src/feature-flags/engine/FeatureFlagRuntime";
import { InMemoryFeatureFlagProvider } from "../../src/feature-flags/providers/InMemoryFeatureFlagProvider";
import {
  createFeatureFlagRouteGateEvaluator,
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "../../src/feature-flags/express";

type Gate = {
  keys?: string[];
  match?: "any" | "all";
  phase?: "request" | "bootstrap";
  hideAs?: 403 | 404;
  source?: string;
};

function gate(keys: string[], overrides: Partial<Gate> = {}): any {
  return {
    keys,
    match: "any",
    phase: "request",
    hideAs: 404,
    source: "controller",
    ...overrides,
  };
}

function context(overrides: Record<string, unknown> = {}): any {
  return { phase: "request", ...overrides };
}

function flagClient(
  flags: Record<string, boolean>,
  options: {
    status?: string;
    domain?: string;
    name?: string;
    onEvaluate?: (
      key: string,
      defaultValue?: boolean,
      context?: unknown
    ) => void;
  } = {}
): any {
  return {
    metadata: { domain: options.domain ?? "test-domain", name: options.name },
    providerStatus: options.status ?? "READY",
    getBooleanValue: (
      key: string,
      defaultValue = false,
      evaluationContext?: unknown
    ) => {
      options.onEvaluate?.(key, defaultValue, evaluationContext);
      return key in flags ? flags[key] : defaultValue;
    },
  };
}

function injectedRouteGates(withGetter = true) {
  let current: any;
  const setter = jest.fn((evaluator: any) => {
    current = evaluator;
  });
  const module: {
    setRouteGateEvaluator: typeof setter;
    getRouteGateEvaluator?: () => any;
  } = {
    setRouteGateEvaluator: setter,
  };
  if (withGetter) {
    module.getRouteGateEvaluator = () => current;
  }
  return {
    module,
    setter,
    get current() {
      return current;
    },
    set(evaluator: any) {
      current = evaluator;
    },
    clear() {
      current = undefined;
      setter.mockClear();
    },
  };
}

const cleanups: Array<() => void> = [];

function resetState(): void {
  FeatureFlagRuntime.reset();
  setExpressRouteGateEvaluator(undefined);
  while (cleanups.length) cleanups.pop()!();
}

describe("feature-flags/express evaluator", () => {
  beforeEach(resetState);
  afterEach(() => {
    resetState();
    jest.restoreAllMocks();
  });

  it("evaluates any (default) and all match modes with Boolean semantics", () => {
    const client = flagClient({ alpha: false, beta: true, gamma: false });
    const evaluator = createFeatureFlagRouteGateEvaluator(client);
    expect(evaluator(gate(["alpha", "beta"], { match: "any" }), context())).toBe(
      true
    );
    expect(evaluator(gate(["alpha", "gamma"], { match: "any" }), context())).toBe(
      false
    );
    expect(evaluator(gate(["alpha", "beta"], { match: "all" }), context())).toBe(
      false
    );
    expect(evaluator(gate(["beta"], { match: "all" }), context())).toBe(true);
    expect(evaluator(gate(["alpha", "beta"], { match: undefined }), context())).toBe(
      true
    );
  });

  it("returns true for empty or missing keys, forwards explicit plain context, and never falls back to the HTTP request", () => {
    const thrower = createFeatureFlagRouteGateEvaluator(() => {
      throw new Error("not expected");
    });
    expect(thrower(gate([]), context())).toBe(true);
    expect(thrower({} as any, context())).toBe(true);

    const calls: any[][] = [];
    const evaluator = createFeatureFlagRouteGateEvaluator({
      getBooleanValue: (
        key: string,
        defaultValue?: boolean,
        evaluationContext?: unknown
      ) => {
        calls.push([key, defaultValue, evaluationContext]);
        return key === "alpha";
      },
    });
    const explicitContext = { targetingKey: "user-1" };
    const request = { headers: { authorization: "secret" } };
    expect(
      evaluator(gate(["alpha"]), context({ context: explicitContext, request }))
    ).toBe(true);
    expect(calls[0]).toEqual(["alpha", false, explicitContext]);
    expect(evaluator(gate(["alpha"]), context({ context: null, request }))).toBe(
      true
    );
    expect(calls[1]).toEqual(["alpha", false, undefined]);
  });

  it("denies missing, disabled, and throwing evaluations", async () => {
    const evaluator = createFeatureFlagRouteGateEvaluator();
    expect(evaluator(gate(["missing"]), context())).toBe(false);

    const provider = new InMemoryFeatureFlagProvider({
      enabled: true,
      disabled: { enabled: false },
    });
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["enabled", "disabled"],
    });
    await engine.initialize();
    FeatureFlagRuntime.useClient(engine);
    expect(evaluator(gate(["enabled"]), context())).toBe(true);
    expect(evaluator(gate(["disabled"]), context())).toBe(false);

    expect(
      createFeatureFlagRouteGateEvaluator({
        getBooleanValue: () => {
          throw new Error("boom");
        },
      })(gate(["alpha"]), context())
    ).toBe(false);
    expect(
      createFeatureFlagRouteGateEvaluator(() => {
        throw new Error("resolver boom");
      })(gate(["alpha"]), context())
    ).toBe(false);
    expect(
      createFeatureFlagRouteGateEvaluator({} as any)(gate(["alpha"]), context())
    ).toBe(false);
  });

  it("resolves the runtime lazily after install for useClient and configure", async () => {
    const evaluator = createFeatureFlagRouteGateEvaluator();
    FeatureFlagRuntime.useClient(flagClient({ alpha: false }));
    expect(evaluator(gate(["alpha"]), context())).toBe(false);
    FeatureFlagRuntime.useClient(flagClient({ alpha: true }));
    expect(evaluator(gate(["alpha"]), context())).toBe(true);

    FeatureFlagRuntime.reset();
    await FeatureFlagRuntime.configure({
      provider: new InMemoryFeatureFlagProvider({ alpha: true }),
      keys: ["alpha"],
    });
    expect(evaluator(gate(["alpha"]), context())).toBe(true);
  });
});

describe("feature-flags/express install and status", () => {
  beforeEach(resetState);
  afterEach(() => {
    resetState();
    jest.restoreAllMocks();
  });

  it("loads @decaf-ts/for-express by default and installs idempotently", async () => {
    const first = await installFeatureFlagExpressRouteGateEvaluator();
    const second = await installFeatureFlagExpressRouteGateEvaluator();

    expect(typeof first).toBe("function");
    expect(second).toBe(first);
    expect(getExpressRouteGateEvaluator()).toBe(first);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("preserves an external for-express evaluator unless force is set", async () => {
    const ours = await installFeatureFlagExpressRouteGateEvaluator();
    const external = () => true;
    setExpressRouteGateEvaluator(external);

    const preserved = await installFeatureFlagExpressRouteGateEvaluator();
    expect(preserved).toBe(external);
    expect(getExpressRouteGateEvaluator()).toBe(external);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "external",
      evaluator: "external",
    });

    const forced = await installFeatureFlagExpressRouteGateEvaluator({
      force: true,
    });
    expect(forced).not.toBe(ours);
    expect(forced).not.toBe(external);
    expect(getExpressRouteGateEvaluator()).toBe(forced);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("supports injected routeGates modules with and without a getter", async () => {
    const withGetter = injectedRouteGates(true);
    cleanups.push(() => withGetter.clear());
    const installed = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: withGetter.module,
    });
    expect(withGetter.setter).toHaveBeenCalledWith(installed);
    expect(withGetter.current).toBe(installed);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });

    const external = () => true;
    withGetter.set(external);
    expect(
      await installFeatureFlagExpressRouteGateEvaluator({
        routeGates: withGetter.module,
      })
    ).toBe(external);
    expect(getFeatureFlagExpressStatus().routeGate.source).toBe("external");

    const forced = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: withGetter.module,
      force: true,
    });
    expect(forced).not.toBe(external);
    expect(withGetter.current).toBe(forced);
    expect(getFeatureFlagExpressStatus().routeGate.source).toBe("default");

  });

  it("binds an explicit client and reports explicit/custom status", async () => {
    const calls: string[] = [];
    const evaluator = await installFeatureFlagExpressRouteGateEvaluator({
      client: {
        getBooleanValue: (key: string) => {
          calls.push(key);
          return key === "explicit.flag";
        },
      },
    });
    FeatureFlagRuntime.useClient(flagClient({ "explicit.flag": false }));
    expect(evaluator(gate(["explicit.flag"]), context())).toBe(true);
    expect(calls).toEqual(["explicit.flag"]);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "explicit",
      evaluator: "custom",
    });

    const external = () => true;
    setExpressRouteGateEvaluator(external);
    const forced = await installFeatureFlagExpressRouteGateEvaluator({
      force: true,
      client: () => ({ getBooleanValue: () => false }),
    });
    expect(forced).not.toBe(external);
    expect(getExpressRouteGateEvaluator()).toBe(forced);
    expect(getFeatureFlagExpressStatus().routeGate).toMatchObject({
      source: "explicit",
      evaluator: "custom",
    });
  });

  it("reports readiness, provider metadata, source, and serializable status shape", async () => {
    FeatureFlagRuntime.useClient(
      flagClient({ alpha: true }, { domain: "billing", name: "memory" })
    );
    await installFeatureFlagExpressRouteGateEvaluator();
    const status = getFeatureFlagExpressStatus();

    expect(status).toMatchObject({
      ready: true,
      provider: { status: "READY", domain: "billing", provider: "memory" },
      routeGate: {
        framework: "express",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof status.checkedAt).toBe("number");
    expect(JSON.parse(JSON.stringify(status))).toEqual({
      ready: true,
      provider: {
        status: "READY",
        domain: "billing",
        provider: "memory",
      },
      routeGate: {
        framework: "express",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
      checkedAt: status.checkedAt,
    });

    FeatureFlagRuntime.useClient(
      flagClient({ alpha: true }, { status: "NOT_READY", name: "not-ready" })
    );
    expect(getFeatureFlagExpressStatus().ready).toBe(false);

    setExpressRouteGateEvaluator(undefined);
    FeatureFlagRuntime.useClient(flagClient({ alpha: true }));
    const noGate = getFeatureFlagExpressStatus();
    expect(noGate.ready).toBe(false);
    expect(noGate.routeGate).toEqual({
      framework: "express",
      installed: false,
      source: "none",
      evaluator: "none",
    });
  });

  it("captures provider status failures as ERROR without throwing", async () => {
    await installFeatureFlagExpressRouteGateEvaluator();
    FeatureFlagRuntime.useClient({
      metadata: { domain: "broken", name: "broken-provider" },
      get providerStatus(): never {
        throw new Error("express provider unavailable");
      },
      getBooleanValue: () => false,
    } as any);

    const status = getFeatureFlagExpressStatus();
    expect(status.ready).toBe(false);
    expect(status.provider).toEqual({
      status: "ERROR",
      error: "express provider unavailable",
    });
    expect(() => JSON.stringify(status)).not.toThrow();
  });

  it("sanitizes and truncates secret-bearing provider status errors", async () => {
    await installFeatureFlagExpressRouteGateEvaluator();
    FeatureFlagRuntime.useClient({
      metadata: { domain: "broken", name: "secret-provider" },
      get providerStatus(): never {
        throw new Error(
          `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
        );
      },
      getBooleanValue: () => false,
    } as any);

    const status = getFeatureFlagExpressStatus();
    expect(status.ready).toBe(false);
    expect(status.provider.status).toBe("ERROR");
    expect(status.provider.error).toContain(
      "//[REDACTED]@flags.example.com"
    );
    expect(status.provider.error).toContain("token=[REDACTED]");
    expect(status.provider.error).toContain("secret=[REDACTED]");
    expect(status.provider.error).toContain("other=ok");
    expect(status.provider.error).not.toContain("user:pass");
    expect(status.provider.error).not.toContain("abc");
    expect(status.provider.error).not.toContain("xyz");
    expect(status.provider.error!.length).toBeLessThanOrEqual(240);
  });

  it("captures runtime client resolution failures as ERROR provider status", async () => {
    await installFeatureFlagExpressRouteGateEvaluator();
    jest.spyOn(FeatureFlagRuntime, "client").mockImplementation(() => {
      throw new Error("express runtime unavailable");
    });
    const status = getFeatureFlagExpressStatus();
    expect(status.ready).toBe(false);
    expect(status.provider).toEqual({
      status: "ERROR",
      error: "express runtime unavailable",
    });
  });
});
