import { jest } from "@jest/globals";
import { InternalError } from "@decaf-ts/db-decorators";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagEngine,
  FeatureFlagService,
  RepositoryFeatureFlagProvider,
} from "../../src/feature-flags";

beforeEach(() => Injectables.setRegistry(Injectables.clone()));
afterEach(() => jest.restoreAllMocks());

type Row = Record<string, any>;

function createFeatureRepository(initial: Row[]) {
  let rows = initial.map((row) => ({ ...row }));
  let failure: Error | undefined;
  const counters = { select: 0 };
  return {
    rows: () => rows.map((row) => ({ ...row })),
    counters,
    setRows(next: Row[]) {
      rows = next.map((row) => ({ ...row }));
    },
    fail(error: Error | undefined) {
      failure = error;
    },
    select() {
      counters.select += 1;
      return {
        execute: async () => {
          if (failure) throw failure;
          return rows.map((row) => ({ ...row }));
        },
      };
    },
  };
}

class StaticReader extends EnvironmentFeatureFlagReader {
  constructor(private readonly registry: Record<string, unknown>) {
    super();
  }
  override async read() {
    return { ...this.registry } as any;
  }
}

describe("RepositoryFeatureFlagProvider failure policy (Q7)", () => {
  it("defaults to fail-closed: provider rejects and engine returns caller defaults with error details", async () => {
    const failure = new Error("repo unavailable");
    let fail = false;
    const source = {
      resolveFeatureFlags: jest.fn(async () => {
        if (fail) throw failure;
        return { alpha: true };
      }),
    };
    const onError = jest.fn();
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      onError,
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    fail = true;
    provider.refresh();
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).rejects.toThrow("repo unavailable");
    expect(provider.lastError).toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure);

    const engine = new FeatureFlagEngine({ provider, keys: ["alpha"] });
    await engine.initialize();
    const details = engine.getBooleanDetails("alpha", true);
    expect(details).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(details.errorMessage).toContain("repo unavailable");
    expect(engine.getBooleanValue("alpha", false)).toBe(false);
    expect(engine.lastError).toBeInstanceOf(Error);
  });

  it("ignore retains last-known-good within maxStaleMs and drops stale repository values beyond it", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    let fail = false;
    const failure = new Error("repo down");
    const onError = jest.fn();
    const onStale = jest.fn();
    const source = {
      resolveFeatureFlags: jest.fn(async () => {
        if (fail) throw failure;
        return { alpha: true };
      }),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      failurePolicy: "ignore",
      ttlMs: 1_000,
      maxStaleMs: 5_000,
      fallback: { alpha: false, gamma: true },
      onError,
      onStale,
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    fail = true;
    provider.refresh();
    now.mockReturnValue(3_000);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      provider.resolveBooleanEvaluation("gamma", false)
    ).resolves.toMatchObject({ value: true });
    expect(provider.lastError).toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onStale).toHaveBeenCalledWith({ ageMs: 2_000, maxStaleMs: 5_000 });
    const staleCalls = onStale.mock.calls.length;
    expect(staleCalls).toBeGreaterThan(0);

    onStale.mockClear();
    provider.refresh();
    now.mockReturnValue(7_000);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("gamma", false)
    ).resolves.toMatchObject({ value: true });
    expect(onStale).not.toHaveBeenCalled();
    expect(provider.lastError).toBe(failure);
    now.mockRestore();
  });

  it("ignore policy drops stale repository values beyond maxStaleMs before ttlMs expires", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    let fail = false;
    const failure = new Error("repo down");
    const source = {
      resolveFeatureFlags: jest.fn(async () => {
        if (fail) throw failure;
        return { alpha: true };
      }),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      failurePolicy: "ignore",
      ttlMs: 10_000,
      maxStaleMs: 1_000,
      fallback: { envOnly: true },
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    fail = true;
    await expect(provider.reloadSnapshot()).resolves.toMatchObject({
      alpha: true,
      envOnly: true,
    });
    expect(provider.lastError).toBe(failure);

    now.mockReturnValue(11_000);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    now.mockReturnValue(11_001);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("envOnly", false)
    ).resolves.toMatchObject({ value: true });
    now.mockRestore();
  });

  it("ignore policy drops stale repository values at any positive age when maxStaleMs is 0", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(5_000);
    let fail = false;
    const failure = new Error("repo down");
    const source = {
      resolveFeatureFlags: jest.fn(async () => {
        if (fail) throw failure;
        return { alpha: true };
      }),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      failurePolicy: "ignore",
      ttlMs: 10_000,
      maxStaleMs: 0,
      fallback: { envOnly: true },
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    fail = true;
    provider.refresh();
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    expect(provider.lastError).toBe(failure);

    now.mockReturnValue(5_001);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("envOnly", false)
    ).resolves.toMatchObject({ value: true });
    now.mockRestore();
  });

  it("defaults maxStaleMs to ttlMs for the ignore policy", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    let fail = false;
    const source = {
      resolveFeatureFlags: jest.fn(async () => {
        if (fail) throw new Error("repo down");
        return { alpha: true };
      }),
    };
    const onStale = jest.fn();
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      failurePolicy: "ignore",
      ttlMs: 1_000,
      fallback: { alpha: false, gamma: true },
      onStale,
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    fail = true;
    provider.refresh();
    now.mockReturnValue(2_000);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    expect(onStale).toHaveBeenCalledWith({
      ageMs: 1_000,
      maxStaleMs: 1_000,
    });

    onStale.mockClear();
    provider.refresh();
    now.mockReturnValue(2_001);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("gamma", false)
    ).resolves.toMatchObject({ value: true });
    expect(onStale).not.toHaveBeenCalled();
    now.mockRestore();
  });
});

describe("FeatureFlagService failure policy (Q7)", () => {
  it("defaults to fail-closed: async reads return {}, status ERROR, error event and explicit refresh rejects", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const failure = new Error("db down");
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const onRepositoryError = jest.fn();
    const events: any[] = [];
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ alpha: true }),
      repository: repository as any,
      cacheTtlMs: 1_000,
      onRepositoryError,
    });
    expect(service.providerStatus).toBe("READY");
    service.subscribe((event) => events.push(event));

    repository.fail(failure);
    now.mockReturnValue(5_000);

    expect(await service.resolveFeatureFlags()).toEqual({});
    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(onRepositoryError).toHaveBeenCalledWith(failure);
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "decaf-feature-flag-service",
      reason: "ttl-expired",
      error: "db down",
    });
    expect(JSON.parse(JSON.stringify(errorEvent))).toEqual(errorEvent);
    expect(service.isEnabled("alpha")).toBe(false);

    await expect(service.refreshNow("manual")).rejects.toBeInstanceOf(
      InternalError
    );
    now.mockRestore();
  });

  it("ignore retains last-known-good within maxStaleMs and drops stale repository values beyond it", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const failure = new Error("db down");
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const onRepositoryError = jest.fn();
    const events: any[] = [];
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ envOnly: true }),
      repository: repository as any,
      cacheTtlMs: 1_000,
      maxStaleMs: 5_000,
      repositoryFailurePolicy: "ignore",
      onRepositoryError,
    });
    service.subscribe((event) => events.push(event));
    expect(await service.resolveFeatureFlags()).toMatchObject({
      alpha: true,
      envOnly: true,
    });

    repository.fail(failure);
    now.mockReturnValue(3_000);
    const within = await service.resolveFeatureFlags();
    expect(within).toMatchObject({ alpha: true, envOnly: true });
    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(onRepositoryError).toHaveBeenCalledWith(failure);
    expect(
      events.some((event) => event.type === "error" && event.error === "db down")
    ).toBe(true);
    expect(service.isEnabled("alpha")).toBe(true);

    events.length = 0;
    now.mockReturnValue(8_000);
    const beyond = await service.resolveFeatureFlags();
    expect(beyond).toEqual({ envOnly: true });
    expect(beyond).not.toHaveProperty("alpha");
    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    expect(service.isEnabled("alpha")).toBe(false);
    expect(service.isEnabled("envOnly")).toBe(true);
    const change = events.find((event) => event.type === "change");
    expect(change).toMatchObject({
      type: "change",
      changedKeys: [],
      addedKeys: [],
      removedKeys: ["alpha"],
    });
    expect(JSON.parse(JSON.stringify(change))).toEqual(change);
    now.mockRestore();
  });

  it("ignore policy drops stale service values beyond maxStaleMs before cacheTtlMs expires", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    const failure = new Error("db down");
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ envOnly: true }),
      repository: repository as any,
      cacheTtlMs: 10_000,
      maxStaleMs: 1_000,
      repositoryFailurePolicy: "ignore",
    });
    expect(await service.resolveFeatureFlags()).toMatchObject({
      alpha: true,
      envOnly: true,
    });

    repository.fail(failure);
    await service.refreshNow("manual");
    expect(service.providerStatus).toBe("ERROR");
    expect(service.isEnabled("alpha")).toBe(true);

    now.mockReturnValue(11_000);
    expect(service.isEnabled("alpha")).toBe(true);

    now.mockReturnValue(11_001);
    expect(service.isEnabled("alpha")).toBe(false);
    const beyond = await service.resolveFeatureFlags();
    expect(beyond).toEqual({ envOnly: true });
    expect(beyond).not.toHaveProperty("alpha");
    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBe(failure);
    now.mockRestore();
  });

  it("ignore policy drops stale service values at any positive age when maxStaleMs is 0", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(5_000);
    const failure = new Error("db down");
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ envOnly: true }),
      repository: repository as any,
      cacheTtlMs: 10_000,
      maxStaleMs: 0,
      repositoryFailurePolicy: "ignore",
    });

    repository.fail(failure);
    await service.refreshNow("manual");
    expect(service.providerStatus).toBe("ERROR");
    expect(service.isEnabled("alpha")).toBe(true);

    now.mockReturnValue(5_001);
    expect(service.isEnabled("alpha")).toBe(false);
    await expect(service.resolveFeatureFlags()).resolves.toEqual({
      envOnly: true,
    });
    expect(service.isEnabled("envOnly")).toBe(true);
    now.mockRestore();
  });

  it("default fail-closed policy keeps dropping stale service values even with a large maxStaleMs", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ envOnly: true }),
      repository: repository as any,
      cacheTtlMs: 1_000,
      maxStaleMs: 60_000,
    });
    expect(service.isEnabled("alpha")).toBe(true);

    repository.fail(new Error("db down"));
    now.mockReturnValue(2_000);
    await expect(service.resolveFeatureFlags()).resolves.toEqual({});
    expect(service.isEnabled("alpha")).toBe(false);
    expect(service.providerStatus).toBe("ERROR");
    now.mockRestore();
  });

  it("sanitizes and truncates secret-bearing repository errors in error events", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const events: any[] = [];
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      cacheTtlMs: 1_000,
    });
    service.subscribe((event) => events.push(event));
    repository.fail(
      new Error(
        `connect https://user:pass@db.example.com/flags?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
      )
    );
    now.mockReturnValue(5_000);

    await expect(service.resolveFeatureFlags()).resolves.toEqual({});
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "decaf-feature-flag-service",
      reason: "ttl-expired",
    });
    expect(errorEvent.error).toContain("//[REDACTED]@db.example.com");
    expect(errorEvent.error).toContain("token=[REDACTED]");
    expect(errorEvent.error).toContain("secret=[REDACTED]");
    expect(errorEvent.error).toContain("other=ok");
    expect(errorEvent.error).not.toContain("user:pass");
    expect(errorEvent.error).not.toContain("abc");
    expect(errorEvent.error).not.toContain("xyz");
    expect(errorEvent.error.length).toBeLessThanOrEqual(240);

    let manualError: unknown;
    try {
      await service.refreshNow("manual");
    } catch (error) {
      manualError = error;
    }
    expect(manualError).toBeInstanceOf(InternalError);
    expect((manualError as Error).message).toContain(
      "//[REDACTED]@db.example.com"
    );
    expect((manualError as Error).message).not.toContain("user:pass");
    expect((manualError as Error).message).not.toContain("abc");
    now.mockRestore();
  });

  it("defaults maxStaleMs to cacheTtlMs for the ignore policy", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ envOnly: true }),
      repository: repository as any,
      cacheTtlMs: 1_000,
      repositoryFailurePolicy: "ignore",
    });
    expect(await service.resolveFeatureFlags()).toMatchObject({ alpha: true });

    repository.fail(new Error("db down"));
    now.mockReturnValue(2_000);
    expect(await service.resolveFeatureFlags()).toMatchObject({
      alpha: true,
      envOnly: true,
    });

    now.mockReturnValue(2_001);
    const beyond = await service.resolveFeatureFlags();
    expect(beyond).toEqual({ envOnly: true });
    expect(service.providerStatus).toBe("ERROR");
    now.mockRestore();
  });
});
