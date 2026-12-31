import { jest } from "@jest/globals";
import { InternalError } from "@decaf-ts/db-decorators";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
  FeatureFlagEngine,
  FeatureFlagService,
  RepositoryFeatureFlagProvider,
} from "../../src/feature-flags";

beforeEach(() => Injectables.setRegistry(Injectables.clone()));

type Row = Record<string, any>;

function createFeatureRepository(initial: Row[]) {
  let rows = initial.map((row) => ({ ...row }));
  const counters = { select: 0 };
  return {
    rows: () => rows.map((row) => ({ ...row })),
    setRows(next: Row[]) {
      rows = next.map((row) => ({ ...row }));
    },
    counters,
    select() {
      counters.select += 1;
      return {
        execute: async () => rows.map((row) => ({ ...row })),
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

function createEngineProvider(initial: Record<string, unknown>) {
  const state = {
    registry: { ...initial } as Record<string, unknown>,
    calls: {} as Record<string, number>,
    blockKey: undefined as string | undefined,
    release: undefined as (() => void) | undefined,
    fail: false,
  };
  const provider = {
    metadata: { name: "engine-test" },
    async resolveEvaluation(key: string) {
      state.calls[key] = (state.calls[key] ?? 0) + 1;
      if (state.fail) throw new Error("provider unavailable");
      if (state.blockKey === key) {
        await new Promise<void>((resolve) => {
          state.release = resolve;
        });
      }
      return { value: state.registry[key], reason: "STATIC" as const };
    },
    async resolveBooleanEvaluation(_key: string, defaultValue: boolean) {
      return { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveStringEvaluation(_key: string, defaultValue: string) {
      return { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveNumberEvaluation(_key: string, defaultValue: number) {
      return { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveObjectEvaluation<T>(_key: string, defaultValue: T) {
      return { value: defaultValue, reason: "DEFAULT" as const };
    },
  };
  return { provider, state };
}

describe("RepositoryFeatureFlagProvider TTL and polling", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("defaults ttlMs to 60_000, caches lookups inside the TTL and reloads at expiry", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    let registry = { alpha: true, beta: false };
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ ...registry })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any);

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    registry = { alpha: false, beta: true };

    now.mockReturnValue(1_000 + FEATURE_FLAG_DEFAULT_TTL_MS - 1);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: true });
    await expect(
      provider.resolveBooleanEvaluation("beta", true)
    ).resolves.toMatchObject({ value: false });
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000 + FEATURE_FLAG_DEFAULT_TTL_MS);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("beta", false)
    ).resolves.toMatchObject({ value: true });
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it("treats ttlMs: 0 as explicit no-cache and reloads on every lookup", async () => {
    let registry = { alpha: true };
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ ...registry })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      ttlMs: 0,
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    registry = { alpha: false };
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(2);

    await provider.snapshot();
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(3);
  });

  it("reloads on explicit refresh, reloadSnapshot and refreshNow", async () => {
    let registry = { alpha: true };
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ ...registry })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any);

    expect((await provider.resolveBooleanEvaluation("alpha", false)).value).toBe(
      true
    );
    registry = { alpha: false };
    provider.refresh();
    expect((await provider.resolveBooleanEvaluation("alpha", true)).value).toBe(
      false
    );

    registry = { alpha: true };
    await expect(provider.reloadSnapshot()).resolves.toEqual({ alpha: true });
    registry = { alpha: false };
    await expect(provider.refreshNow()).resolves.toEqual({ alpha: false });
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(4);
  });

  it("deduplicates concurrent lookups and swaps a complete snapshot atomically", async () => {
    let release!: (value: Record<string, boolean>) => void;
    let calls = 0;
    const source = {
      resolveFeatureFlags: jest.fn(() => {
        calls += 1;
        return new Promise<Record<string, boolean>>((resolve) => {
          release = resolve;
        });
      }),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      ttlMs: 0,
    });

    const alphaRead = provider.resolveBooleanEvaluation("alpha", false);
    const betaRead = provider.resolveBooleanEvaluation("beta", false);
    const objectRead = provider.resolveObjectEvaluation("obj", {} as any);
    const snapshotRead = provider.snapshot();
    expect(calls).toBe(1);

    release({ alpha: true, beta: true, obj: { ready: true } as any });
    const [alpha, beta, object, snapshot] = await Promise.all([
      alphaRead,
      betaRead,
      objectRead,
      snapshotRead,
    ]);

    expect(alpha.value).toBe(true);
    expect(beta.value).toBe(true);
    expect(object.value).toEqual({ ready: true });
    expect(snapshot.alpha).toMatchObject({ value: true });
    expect(snapshot.beta).toMatchObject({ value: true });
    expect(snapshot.obj).toMatchObject({ value: { ready: true } });
    expect(calls).toBe(1);
  });

  it("starts opt-in polling at min(ttlMs, pollIntervalMs) and stops cleanly", async () => {
    jest.useFakeTimers();
    let registry = { alpha: true };
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ ...registry })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      polling: true,
      pollIntervalMs: 5_000,
      ttlMs: 60_000,
    });

    expect(provider.polling).toBe(true);
    expect((provider as any).scheduler.interval).toBe(5_000);
    await jest.advanceTimersByTimeAsync(5_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(1);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    registry = { alpha: false };
    await jest.advanceTimersByTimeAsync(5_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(2);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });

    provider.stopPolling();
    expect(provider.polling).toBe(false);
    const callsAfterStop = source.resolveFeatureFlags.mock.calls.length;
    await jest.advanceTimersByTimeAsync(15_000);
    expect(source.resolveFeatureFlags.mock.calls.length).toBe(callsAfterStop);
  });

  it("bounds the polling interval by min(ttlMs, pollIntervalMs) and ignores TTL=0", () => {
    const source = { resolveFeatureFlags: jest.fn(async () => ({})) };
    const bounded = new RepositoryFeatureFlagProvider(source as any, {
      polling: true,
      pollIntervalMs: 10_000,
      ttlMs: 2_000,
    });
    expect((bounded as any).scheduler.interval).toBe(2_000);
    bounded.stopPolling();

    const noCache = new RepositoryFeatureFlagProvider(source as any, {
      polling: true,
      pollIntervalMs: 10_000,
      ttlMs: 0,
    });
    expect((noCache as any).scheduler.interval).toBe(10_000);
    noCache.stopPolling();
  });
});

describe("FeatureFlagService TTL and polling", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("defaults cacheTtlMs to 60_000, serves the cached snapshot inside the TTL and refreshes after expiry", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({ alpha: false }),
      repository: repository as any,
    });

    expect(service.ttl).toBe(FEATURE_FLAG_DEFAULT_TTL_MS);
    expect(service.providerStatus).toBe("READY");
    expect(await service.resolveFeatureFlags()).toMatchObject({ alpha: true });
    expect(repository.counters.select).toBe(1);

    repository.setRows([{ key: "alpha", enabled: false, config: false }]);
    now.mockReturnValue(10_000 + FEATURE_FLAG_DEFAULT_TTL_MS - 1);
    expect(await service.resolveFeatureFlags()).toMatchObject({ alpha: true });
    expect(repository.counters.select).toBe(1);

    now.mockReturnValue(10_000 + FEATURE_FLAG_DEFAULT_TTL_MS);
    expect(await service.resolveFeatureFlags()).toMatchObject({
      alpha: false,
    });
    expect(repository.counters.select).toBe(2);
    now.mockRestore();
  });

  it("treats cacheTtlMs: 0 as explicit no-cache and refreshes on every async read", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      cacheTtlMs: 0,
    });

    expect(service.ttl).toBe(0);
    expect(repository.counters.select).toBe(1);

    expect(await service.resolveFeatureFlags()).toMatchObject({ alpha: true });
    expect(repository.counters.select).toBe(2);

    repository.setRows([{ key: "alpha", enabled: false, config: false }]);
    expect(await service.resolveFeatureFlags()).toMatchObject({
      alpha: false,
    });
    expect(repository.counters.select).toBe(3);

    repository.setRows([{ key: "alpha", enabled: true, config: true }]);
    expect(await service.resolveFeatureFlags()).toMatchObject({ alpha: true });
    expect(repository.counters.select).toBe(4);
  });

  it("starts opt-in polling with pollIntervalMs and stops on demand", async () => {
    jest.useFakeTimers();
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      polling: true,
      pollIntervalMs: 10_000,
    });

    expect(service.polling).toBe(true);
    expect((service as any).scheduler.interval).toBe(10_000);
    const selectsAfterInit = repository.counters.select;

    repository.setRows([{ key: "alpha", enabled: false, config: false }]);
    await jest.advanceTimersByTimeAsync(10_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(repository.counters.select).toBe(selectsAfterInit + 1);
    expect(service.isEnabled("alpha")).toBe(false);

    service.stopPolling();
    expect(service.polling).toBe(false);
    const selectsAfterStop = repository.counters.select;
    await jest.advanceTimersByTimeAsync(30_000);
    expect(repository.counters.select).toBe(selectsAfterStop);
  });

  it("bounds the polling interval by min(cacheTtlMs, pollIntervalMs)", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      polling: true,
      pollIntervalMs: 10_000,
      cacheTtlMs: 3_000,
    });
    expect((service as any).scheduler.interval).toBe(3_000);
    service.stopPolling();
  });

  it("uses pollIntervalMs unchanged when cacheTtlMs is 0", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      polling: true,
      pollIntervalMs: 10_000,
      cacheTtlMs: 0,
    });
    expect((service as any).scheduler.interval).toBe(10_000);
    service.stopPolling();
  });

  it("deduplicates concurrent refresh triggers and swaps complete snapshots atomically", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
      cacheTtlMs: 1_000,
    });
    expect(service.isEnabled("alpha")).toBe(true);
    expect(repository.counters.select).toBe(1);

    let release!: () => void;
    let pendingSelects = 0;
    repository.select = () => {
      pendingSelects += 1;
      return {
        execute: () =>
          new Promise<Row[]>((resolve) => {
            release = () =>
              resolve([{ key: "alpha", enabled: false, config: false }]);
          }),
      };
    };

    now.mockReturnValue(5_000);
    const reads = Promise.all([
      service.resolveFeatureFlags(),
      service.resolveFeatureFlags(),
      service.resolveFeatureFlags(),
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pendingSelects).toBe(1);
    // Expired snapshot fails closed synchronously while the refresh is in flight.
    expect(service.isEnabled("alpha")).toBe(false);

    release();
    const results = await reads;
    expect(results).toHaveLength(3);
    expect(results.every((registry) => registry.alpha === false)).toBe(true);
    expect(service.isEnabled("alpha")).toBe(false);
    expect(pendingSelects).toBe(1);
    now.mockRestore();
  });

  it("deduplicates concurrent explicit refreshNow calls", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
    });

    let release!: () => void;
    let calls = 0;
    repository.select = () => {
      calls += 1;
      return {
        execute: () =>
          new Promise<Row[]>((resolve) => {
            release = () =>
              resolve([{ key: "alpha", enabled: false, config: false }]);
          }),
      };
    };

    const first = service.refreshNow("manual");
    const second = service.refreshNow("poll");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);

    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ alpha: false });
    expect(b).toEqual({ alpha: false });
    expect(calls).toBe(1);
  });

  it("throws PROVIDER_NOT_READY and still fails closed on repository errors", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
    });
    repository.select = () => ({
      execute: async () => {
        throw new Error("unavailable");
      },
    });
    await expect(service.refreshNow("manual")).rejects.toBeInstanceOf(
      InternalError
    );
    expect(service.providerStatus).toBe("ERROR");
  });
});

describe("FeatureFlagEngine TTL and polling", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("exposes explicit TTL and polling defaults and keeps polling opt-in", async () => {
    const { provider, state } = createEngineProvider({ alpha: true });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha"],
    });

    expect(engine.ttl).toBe(FEATURE_FLAG_DEFAULT_TTL_MS);
    expect(engine.pollInterval).toBe(FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS);
    expect(engine.isPolling).toBe(false);
    await engine.initialize();
    expect(engine.isPolling).toBe(false);
    expect(state.calls.alpha).toBe(1);
  });

  it("returns fail-closed defaults with error details when the TTL expires without a fresh refresh", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    const { provider, state } = createEngineProvider({ alpha: true });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha"],
      ttlMs: 1_000,
    });
    await engine.initialize();
    const events: any[] = [];
    engine.subscribe((event) => events.push(event));
    expect(engine.getBooleanValue("alpha", false)).toBe(true);

    state.registry.alpha = false;
    now.mockReturnValue(11_000);

    const details = engine.getBooleanDetails("alpha", true);
    expect(details).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(details.errorMessage).toContain("1000ms");
    expect(engine.getBooleanValue("alpha", false)).toBe(false);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      events.some(
        (event) => event.type === "refresh" && event.reason === "ttl-expired"
      )
    ).toBe(true);
    expect(engine.lastRefreshAt).toBe(11_000);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    now.mockRestore();
  });

  it("treats ttlMs: 0 as an expiry opt-out and keeps serving the warmed snapshot", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    const { provider, state } = createEngineProvider({ alpha: true });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha"],
      ttlMs: 0,
    });
    await engine.initialize();
    state.registry.alpha = false;
    now.mockReturnValue(999_999);

    expect(engine.getBooleanDetails("alpha", true)).toMatchObject({
      value: true,
      reason: "STATIC",
    });
    expect(engine.lastRefreshAt).toBe(10_000);
    expect(state.calls.alpha).toBe(1);
    now.mockRestore();
  });

  it("supports opt-in polling and bounds the effective interval by min(TTL, poll)", async () => {
    jest.useFakeTimers();
    const { provider, state } = createEngineProvider({ alpha: true });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha"],
      polling: true,
      pollIntervalMs: 10_000,
      ttlMs: 3_000,
    });
    await engine.initialize();

    expect(engine.isPolling).toBe(true);
    expect(engine.pollInterval).toBe(10_000);
    expect(engine.ttl).toBe(3_000);
    expect(state.calls.alpha).toBe(1);

    state.registry.alpha = false;
    await jest.advanceTimersByTimeAsync(3_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(state.calls.alpha).toBe(2);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);

    await jest.advanceTimersByTimeAsync(3_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(state.calls.alpha).toBe(3);

    engine.stopPolling();
    expect(engine.isPolling).toBe(false);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(state.calls.alpha).toBe(3);
  });

  it("deduplicates concurrent refresh calls and swaps the complete snapshot atomically", async () => {
    const { provider, state } = createEngineProvider({
      alpha: true,
      beta: true,
    });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha", "beta"],
    });
    await engine.initialize();
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanValue("beta", false)).toBe(true);

    state.registry = { alpha: false, beta: false };
    state.blockKey = "beta";
    const first = engine.refresh(undefined, "manual");
    const second = engine.refresh(undefined, "poll");
    expect(second).toBe(first);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.calls.alpha).toBe(2);
    expect(state.calls.beta).toBe(2);

    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanValue("beta", false)).toBe(true);

    state.release?.();
    await Promise.all([first, second]);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    expect(engine.getBooleanValue("beta", true)).toBe(false);
    expect(state.calls.alpha).toBe(2);
    expect(state.calls.beta).toBe(2);
  });
});
