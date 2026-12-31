import { jest } from "@jest/globals";
import {
  getRouteGateEvaluator,
  setRouteGateEvaluator,
} from "@decaf-ts/for-nest";
import { FeatureFlagEngine } from "../../src/feature-flags/engine/FeatureFlagEngine";
import { FeatureFlagRuntime } from "../../src/feature-flags/engine/FeatureFlagRuntime";
import { InMemoryFeatureFlagProvider } from "../../src/feature-flags/providers/InMemoryFeatureFlagProvider";
import {
  createFeatureFlagRouteGateEvaluator,
  FeatureFlagModule,
  getFeatureFlagNestStatus,
  installFeatureFlagNestRouteGateEvaluator,
} from "../../src/feature-flags/nest";

async function waitForInstalledOnImport(): Promise<unknown> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const installed = getRouteGateEvaluator();
    if (typeof installed === "function") return installed;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return getRouteGateEvaluator();
}

const installedOnImport = await waitForInstalledOnImport();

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

function resetState(): void {
  FeatureFlagRuntime.reset();
  setRouteGateEvaluator(undefined);
}

describe("feature-flags/nest import-time installation", () => {
  afterEach(() => {
    resetState();
    jest.restoreAllMocks();
  });

  it("installs the default evaluator on import without a manual setRouteGateEvaluator call", () => {
    expect(typeof installedOnImport).toBe("function");
    expect(getRouteGateEvaluator()).toBe(installedOnImport);
    const status = getFeatureFlagNestStatus();
    expect(status.routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });
});

describe("feature-flags/nest evaluator", () => {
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

  it("returns true for empty or missing keys even with a throwing client resolver", () => {
    const evaluator = createFeatureFlagRouteGateEvaluator(() => {
      throw new Error("client resolver must not be called for empty keys");
    });
    expect(evaluator(gate([]), context())).toBe(true);
    expect(evaluator({} as any, context())).toBe(true);
    expect(evaluator(gate(["alpha"]), context())).toBe(false);
  });

  it("forwards explicit plain context.context and the false default to the client, never falling back to the HTTP request", () => {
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

    const explicitContext = { targetingKey: "user-1", route: "/explicit" };
    const request = { headers: { authorization: "secret" }, path: "/request" };
    expect(
      evaluator(
        gate(["alpha"]),
        context({ context: explicitContext, request })
      )
    ).toBe(true);
    expect(calls[0]).toEqual(["alpha", false, explicitContext]);

    expect(evaluator(gate(["alpha"]), context({ context: null, request }))).toBe(
      true
    );
    expect(calls[1]).toEqual(["alpha", false, undefined]);
  });

  it("denies missing runtime keys and disabled flags", async () => {
    const missingEvaluator = createFeatureFlagRouteGateEvaluator();
    expect(missingEvaluator(gate(["flag.unset"]), context())).toBe(false);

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

    const evaluator = createFeatureFlagRouteGateEvaluator();
    expect(evaluator(gate(["enabled"]), context())).toBe(true);
    expect(evaluator(gate(["disabled"]), context())).toBe(false);
    expect(evaluator(gate(["missing"]), context())).toBe(false);
  });

  it("denies rather than allows when the client or resolver throws or lacks getBooleanValue", () => {
    const throwingClient = {
      getBooleanValue: () => {
        throw new Error("provider exploded");
      },
    };
    expect(
      createFeatureFlagRouteGateEvaluator(throwingClient)(
        gate(["alpha"]),
        context()
      )
    ).toBe(false);
    expect(
      createFeatureFlagRouteGateEvaluator(() => {
        throw new Error("resolver exploded");
      })(gate(["alpha"]), context())
    ).toBe(false);
    expect(
      createFeatureFlagRouteGateEvaluator({} as any)(gate(["alpha"]), context())
    ).toBe(false);

    FeatureFlagRuntime.useClient(throwingClient as any);
    expect(
      createFeatureFlagRouteGateEvaluator()(gate(["alpha"]), context())
    ).toBe(false);
  });

  it("resolves the runtime client lazily after installation for useClient and configure", async () => {
    const evaluator = createFeatureFlagRouteGateEvaluator();
    expect(evaluator(gate(["alpha"]), context())).toBe(false);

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

describe("feature-flags/nest installation and status", () => {
  beforeEach(resetState);
  afterEach(() => {
    resetState();
    jest.restoreAllMocks();
  });

  it("installs a default evaluator, preserves idempotence, and reports default status", async () => {
    const first = await installFeatureFlagNestRouteGateEvaluator();
    const second = await installFeatureFlagNestRouteGateEvaluator();

    expect(typeof first).toBe("function");
    expect(second).toBe(first);
    expect(getRouteGateEvaluator()).toBe(first);

    FeatureFlagRuntime.useClient(
      flagClient({ alpha: true }, { domain: "billing", name: "memory" })
    );
    const status = getFeatureFlagNestStatus();
    expect(status).toMatchObject({
      ready: true,
      provider: { status: "READY", domain: "billing", provider: "memory" },
      routeGate: {
        framework: "nest",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(typeof status.checkedAt).toBe("number");
  });

  it("preserves an external evaluator unless force is requested", async () => {
    const ours = await installFeatureFlagNestRouteGateEvaluator();
    const external = () => true;
    setRouteGateEvaluator(external);

    const preserved = await installFeatureFlagNestRouteGateEvaluator();
    expect(preserved).toBe(external);
    expect(getRouteGateEvaluator()).toBe(external);
    const externalStatus = getFeatureFlagNestStatus();
    expect(externalStatus.routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "external",
      evaluator: "external",
    });

    const forced = await installFeatureFlagNestRouteGateEvaluator({ force: true });
    expect(forced).not.toBe(ours);
    expect(forced).not.toBe(external);
    expect(getRouteGateEvaluator()).toBe(forced);
    expect(getFeatureFlagNestStatus().routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("preserves an external evaluator even before an integrations install", async () => {
    const external = () => false;
    setRouteGateEvaluator(external);
    expect(await installFeatureFlagNestRouteGateEvaluator()).toBe(external);
    expect(getFeatureFlagNestStatus().routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "external",
      evaluator: "external",
    });
  });

  it("binds an explicit client and reports explicit/custom status", async () => {
    const calls: string[] = [];
    const evaluator = await installFeatureFlagNestRouteGateEvaluator({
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
    expect(getFeatureFlagNestStatus().routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "explicit",
      evaluator: "custom",
    });

    const external = () => true;
    setRouteGateEvaluator(external);
    const forced = await installFeatureFlagNestRouteGateEvaluator({
      force: true,
      client: () => ({ getBooleanValue: () => false }),
    });
    expect(forced).not.toBe(external);
    expect(getRouteGateEvaluator()).toBe(forced);
    expect(getFeatureFlagNestStatus().routeGate.source).toBe("explicit");
  });

  it("installs from the FeatureFlagModule.forRoot provider and re-installs from onModuleInit", async () => {
    const dynamicModule = FeatureFlagModule.forRoot();
    expect(dynamicModule.module).toBe(FeatureFlagModule);
    expect(dynamicModule.providers).toHaveLength(1);
    await dynamicModule.providers[0].useFactory();
    const forRootEvaluator = getRouteGateEvaluator();
    expect(typeof forRootEvaluator).toBe("function");
    expect(getFeatureFlagNestStatus().routeGate).toMatchObject({
      source: "default",
      evaluator: "feature-flag-runtime",
      installed: true,
    });

    setRouteGateEvaluator(undefined);
    expect(getFeatureFlagNestStatus().routeGate.installed).toBe(false);

    await new FeatureFlagModule().onModuleInit();
    const reInstalled = getRouteGateEvaluator();
    expect(typeof reInstalled).toBe("function");
    expect(reInstalled).not.toBe(forRootEvaluator);
    expect(getFeatureFlagNestStatus().routeGate).toMatchObject({
      source: "default",
      evaluator: "feature-flag-runtime",
      installed: true,
    });
  });

  it("FeatureFlagModule.forRoot applies explicit options and onModuleInit preserves external evaluators", async () => {
    const explicit = FeatureFlagModule.forRoot({
      client: { getBooleanValue: () => true },
    });
    await explicit.providers[0].useFactory();
    expect(getFeatureFlagNestStatus().routeGate).toMatchObject({
      source: "explicit",
      evaluator: "custom",
    });

    const external = () => false;
    setRouteGateEvaluator(external);
    await new FeatureFlagModule().onModuleInit();
    expect(getRouteGateEvaluator()).toBe(external);
    expect(getFeatureFlagNestStatus().routeGate.source).toBe("external");
  });

  it("reports not ready when the provider is not ready or the gate is not installed", async () => {
    await installFeatureFlagNestRouteGateEvaluator();
    FeatureFlagRuntime.useClient(
      flagClient({ alpha: true }, { status: "NOT_READY", name: "not-ready" })
    );
    const notReadyProvider = getFeatureFlagNestStatus();
    expect(notReadyProvider.ready).toBe(false);
    expect(notReadyProvider.provider.status).toBe("NOT_READY");
    expect(notReadyProvider.routeGate.installed).toBe(true);

    FeatureFlagRuntime.useClient(flagClient({ alpha: true }));
    setRouteGateEvaluator(undefined);
    const notInstalled = getFeatureFlagNestStatus();
    expect(notInstalled.ready).toBe(false);
    expect(notInstalled.routeGate).toEqual({
      framework: "nest",
      installed: false,
      source: "none",
      evaluator: "none",
    });
  });

  it("captures provider status errors as JSON-serializable ERROR status without throwing", async () => {
    await installFeatureFlagNestRouteGateEvaluator();
    FeatureFlagRuntime.useClient({
      metadata: { domain: "broken", name: "broken-provider" },
      get providerStatus(): never {
        throw new Error("provider status unavailable");
      },
      getBooleanValue: () => false,
    } as any);

    const status = getFeatureFlagNestStatus();
    expect(status.ready).toBe(false);
    expect(status.provider).toEqual({
      status: "ERROR",
      error: "provider status unavailable",
    });
    const serialized = JSON.parse(JSON.stringify(status));
    expect(serialized).toEqual({
      ready: false,
      provider: {
        status: "ERROR",
        error: "provider status unavailable",
      },
      routeGate: {
        framework: "nest",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
      checkedAt: status.checkedAt,
    });
    expect(typeof serialized.checkedAt).toBe("number");
  });

  it("sanitizes and truncates secret-bearing provider status errors", async () => {
    await installFeatureFlagNestRouteGateEvaluator();
    FeatureFlagRuntime.useClient({
      metadata: { domain: "broken", name: "secret-provider" },
      get providerStatus(): never {
        throw new Error(
          `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
        );
      },
      getBooleanValue: () => false,
    } as any);

    const status = getFeatureFlagNestStatus();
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
    await installFeatureFlagNestRouteGateEvaluator();
    jest.spyOn(FeatureFlagRuntime, "client").mockImplementation(() => {
      throw new Error("runtime unavailable");
    });

    const status = getFeatureFlagNestStatus();
    expect(status.ready).toBe(false);
    expect(status.provider).toEqual({
      status: "ERROR",
      error: "runtime unavailable",
    });
  });
});
