/**
 * @module integrations/tests/integration/feature-flags-refresh-load
 * @summary Deterministic concurrent refresh/load coverage.
 * @description Exercises single-flight/deduplication, snapshot atomicity, no
 * lost updates, fail-closed behaviour and clean teardown under concurrent
 * load against a real Redis repository, `RepositoryFeatureFlagProvider`,
 * `FeatureFlagService`, `FeatureFlagEngine`, `FeatureFlagRuntime` and a real
 * HTTP OFREP stub.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  OfrepProvider,
  RepositoryFeatureFlagProvider,
  type FeatureFlagRegistry,
  type FeatureFlagValue,
  type ResolutionDetails,
} from "../../src/feature-flags";
import { OfrepTestServer } from "../helpers/ofrep/server";
import {
  cleanupFeatureFlagRedisResources,
  setupFeatureFlagRedisService,
  type FeatureFlagRedisResources,
} from "../helpers/feature-flags/redis-service";
import { createBarrier, waitFor, type Barrier } from "../helpers/feature-flags/async";

jest.setTimeout(60_000);

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});

afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

function registryFromSnapshot(
  snapshot: Record<string, ResolutionDetails<unknown>>
): FeatureFlagRegistry {
  const registry: FeatureFlagRegistry = {};
  for (const [key, details] of Object.entries(snapshot)) {
    if (details.errorCode || details.value === undefined) continue;
    registry[key] = details.value as FeatureFlagValue;
  }
  return registry;
}

class ArmedStaticReader extends EnvironmentFeatureFlagReader {
  calls = 0;
  private armed = false;
  private barrier?: Barrier;

  override async read() {
    this.calls += 1;
    if (this.armed && this.calls === 1) {
      await this.barrier!.promise;
    }
    return { envFlag: true } as any;
  }

  reset() {
    this.calls = 0;
    this.armed = false;
    this.barrier = undefined;
  }

  arm() {
    this.reset();
    this.armed = true;
    this.barrier = createBarrier();
    return {
      waitStarted: () => waitFor(() => this.calls === 1, 3_000),
      release: () => this.barrier!.open(),
    };
  }
}

describe("concurrent refresh load", () => {
  let activeRedis: FeatureFlagRedisResources[] = [];
  let activeServers: OfrepTestServer[] = [];
  let activeProviders: OfrepProvider[] = [];

  async function bootRedis(
    options: Parameters<typeof setupFeatureFlagRedisService>[0] = {}
  ): Promise<FeatureFlagRedisResources> {
    const resources = await setupFeatureFlagRedisService(options);
    activeRedis.push(resources);
    return resources;
  }

  async function startServer(
    flags: Array<{ key: string; value: unknown; reason?: string }>
  ): Promise<OfrepTestServer> {
    const server = new OfrepTestServer({ flags });
    await server.start();
    activeServers.push(server);
    return server;
  }

  function ofrep(
    server: OfrepTestServer,
    options: Record<string, unknown> = {}
  ): OfrepProvider {
    const provider = new OfrepProvider({
      baseUrl: server.baseUrl,
      ...options,
    });
    activeProviders.push(provider);
    return provider;
  }

  beforeEach(() => {
    Injectables.setRegistry(Injectables.clone());
  });

  afterEach(async () => {
    FeatureFlagRuntime.reset();
    const providers = activeProviders;
    activeProviders = [];
    await Promise.allSettled(
      providers.map((provider) => provider.shutdown())
    );
    const servers = activeServers;
    activeServers = [];
    for (const server of servers) {
      await server.stop();
    }
    const redis = activeRedis;
    activeRedis = [];
    for (const resources of redis) {
      await cleanupFeatureFlagRedisResources(resources);
    }
    await Promise.resolve();
    expect(unhandled).toEqual([]);
    jest.restoreAllMocks();
  });

  it("single-flights RepositoryFeatureFlagProvider.reloadSnapshot over a real repository and keeps later updates", async () => {
    const redis = await bootRedis({
      prefix: "loadrepo",
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    let loads = 0;
    const barrier = createBarrier();
    const provider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: async () => {
          loads += 1;
          if (loads === 1) await barrier.promise;
          return redis.service.resolveFeatureFlags();
        },
      },
      { ttlMs: 0 }
    );

    const wave = Array.from({ length: 24 }, () => provider.reloadSnapshot());
    await waitFor(() => loads === 1, 3_000);
    expect(loads).toBe(1);
    barrier.open();
    const results = await Promise.all(wave);
    expect(loads).toBe(1);
    for (const result of results) {
      expect(result).toEqual({ alpha: true });
    }
    expect(await redis.service.resolveFeatureFlags()).toEqual({ alpha: true });

    const row = await redis.featureRepository.findOneBy("key", "alpha");
    await redis.featureRepository.update(
      Object.assign(row, { enabled: false, config: false })
    );
    const next = await provider.reloadSnapshot();
    expect(loads).toBe(2);
    expect(next).toEqual({ alpha: false });
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).resolves.toMatchObject({ value: false });
  });

  it("dedupes RepositoryFeatureFlagProvider concurrent reloads over real OFREP HTTP and fails closed/recovers deterministically", async () => {
    const server = await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
      { key: "beta", value: { enabled: true }, reason: "STATIC" },
      { key: "gamma", value: false, reason: "DISABLED" },
    ]);
    const ofrepProvider = ofrep(server);
    const provider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: async () =>
          registryFromSnapshot(await ofrepProvider.snapshot()),
      },
      { ttlMs: 0, maxStaleMs: 5_000, failurePolicy: "fail-closed" }
    );

    const firstWave = Array.from({ length: 30 }, () =>
      provider.reloadSnapshot()
    );
    const firstResults = await Promise.all(firstWave);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].pathname).toBe("/ofrep/v1/evaluate/flags");
    for (const result of firstResults) {
      expect(result).toEqual({
        alpha: true,
        beta: { enabled: true },
        gamma: false,
      });
    }

    server.setFlags([
      { key: "alpha", value: false, reason: "DISABLED" },
      { key: "beta", value: { enabled: false }, reason: "STATIC" },
      { key: "delta", value: true, reason: "STATIC" },
    ]);
    const secondWave = Array.from({ length: 20 }, () =>
      provider.reloadSnapshot()
    );
    const secondResults = await Promise.all(secondWave);
    expect(server.requests).toHaveLength(2);
    for (const result of secondResults) {
      expect(result).toEqual({
        alpha: false,
        beta: { enabled: false },
        delta: true,
      });
      expect(result).not.toHaveProperty("gamma");
    }

    // A concurrent failure collapses to one HTTP request, rejects every
    // waiter and records the error; clearing the failure recovers cleanly.
    const ignoreStale = jest.fn();
    const ignoreProvider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: async () =>
          registryFromSnapshot(await ofrepProvider.snapshot()),
      },
      {
        ttlMs: 0,
        maxStaleMs: 5_000,
        failurePolicy: "ignore",
        onStale: ignoreStale,
      }
    );
    await expect(ignoreProvider.reloadSnapshot()).resolves.toEqual({
      alpha: false,
      beta: { enabled: false },
      delta: true,
    });
    const requestsBeforeFailure = server.requests.length;
    server.setFailure({ status: 500 });
    const failedWave = Array.from({ length: 20 }, () =>
      provider.reloadSnapshot()
    );
    const settled = await Promise.allSettled(failedWave);
    expect(server.requests).toHaveLength(requestsBeforeFailure + 1);
    expect(settled.every((entry) => entry.status === "rejected")).toBe(true);
    for (const entry of settled) {
      if (entry.status === "rejected") {
        expect(entry.reason).toBeInstanceOf(Error);
        expect((entry.reason as Error).message).toMatch(/HTTP 500/);
      }
    }
    expect(provider.lastError).toBeInstanceOf(Error);
    await expect(
      provider.resolveBooleanEvaluation("alpha", true)
    ).rejects.toThrow(/HTTP 500/);

    const staleWave = Array.from({ length: 20 }, () =>
      ignoreProvider.reloadSnapshot()
    );
    const staleResults = await Promise.all(staleWave);
    expect(server.requests).toHaveLength(requestsBeforeFailure + 3);
    expect(ignoreStale).toHaveBeenCalledTimes(1);
    for (const result of staleResults) {
      expect(result).toEqual({
        alpha: false,
        beta: { enabled: false },
        delta: true,
      });
    }

    server.setFailure(undefined);
    server.setFlag({ key: "alpha", value: true, reason: "STATIC" });
    const recoveryWave = Array.from({ length: 12 }, () =>
      provider.reloadSnapshot()
    );
    const recoveryResults = await Promise.all(recoveryWave);
    expect(server.requests).toHaveLength(requestsBeforeFailure + 4);
    for (const result of recoveryResults) {
      expect(result).toEqual({
        alpha: true,
        beta: { enabled: false },
        delta: true,
      });
    }
  });

  it("single-flights FeatureFlagEngine concurrent refresh per context, swaps complete snapshots and fails closed", async () => {
    const server = await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
      { key: "beta", value: false, reason: "DISABLED" },
    ]);
    const provider = ofrep(server);
    const engine = new FeatureFlagEngine({
      provider,
      keys: ["alpha", "beta"],
      ttlMs: 60_000,
    });
    await engine.initialize();
    expect(server.requests).toHaveLength(2);
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanValue("beta", true)).toBe(false);

    server.setFlag({ key: "alpha", value: false, reason: "DISABLED" });
    server.setFlag({ key: "beta", value: true, reason: "STATIC" });
    const wave = Array.from({ length: 20 }, () =>
      engine.refresh(undefined, "manual")
    );
    await Promise.all(wave);
    expect(server.requests).toHaveLength(4);
    const snapshot = engine.snapshot();
    expect(snapshot.alpha).toMatchObject({ value: false, flagKey: "alpha" });
    expect(snapshot.beta).toMatchObject({ value: true, flagKey: "beta" });
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    expect(engine.getBooleanValue("beta", false)).toBe(true);

    server.setFailure({ status: 500 });
    const failingWave = Array.from({ length: 20 }, () =>
      engine.refresh(undefined, "manual")
    );
    await expect(Promise.all(failingWave)).resolves.toHaveLength(20);
    expect(server.requests).toHaveLength(6);
    const failedDetails = engine.getBooleanDetails("alpha", true);
    expect(failedDetails).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(failedDetails.errorMessage).toMatch(/internal server error/);
    expect(engine.getBooleanDetails("beta", false)).toMatchObject({
      flagKey: "beta",
      value: false,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(engine.snapshot().alpha).toMatchObject({ errorCode: "GENERAL" });
    expect(engine.snapshot().beta).toMatchObject({ errorCode: "GENERAL" });

    server.setFailure(undefined);
    server.setFlag({ key: "alpha", value: true, reason: "STATIC" });
    const recoveredWave = Array.from({ length: 10 }, () =>
      engine.refresh(undefined, "manual")
    );
    await Promise.all(recoveredWave);
    expect(server.requests).toHaveLength(8);
    expect(engine.getBooleanValue("alpha", false)).toBe(true);
    expect(engine.getBooleanDetails("alpha", false).errorCode).toBeUndefined();
    await engine.close();
  });

  it("single-flights FeatureFlagService.refreshNow over a real repository, preserves updates and fails closed concurrently", async () => {
    const reader = new ArmedStaticReader();
    const redis = await bootRedis({
      prefix: "loadsvc",
      reader,
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const repoAny = redis.featureRepository as any;
    const originalSelect = repoAny.select.bind(redis.featureRepository);
    let selectCalls = 0;
    repoAny.select = (...args: any[]) => {
      selectCalls += 1;
      return originalSelect(...args);
    };

    const armed = reader.arm();
    const wave = Array.from({ length: 16 }, () =>
      redis.service.refreshNow("manual")
    );
    await armed.waitStarted();
    expect(selectCalls).toBe(0);
    armed.release();
    const results = await Promise.all(wave);
    expect(reader.calls).toBe(1);
    expect(selectCalls).toBe(1);
    for (const result of results) {
      expect(result).toEqual({ envFlag: true, alpha: true });
    }
    expect(await redis.featureRepository.select().execute()).toHaveLength(1);

    reader.reset();
    const row = await redis.featureRepository.findOneBy("key", "alpha");
    await redis.featureRepository.update(
      Object.assign(row, { enabled: false, config: false })
    );
    selectCalls = 0;
    const next = await redis.service.refreshNow("manual");
    expect(reader.calls).toBe(1);
    expect(selectCalls).toBe(1);
    expect(next).toEqual({ envFlag: true, alpha: false });

    reader.reset();
    await redis.adapter.shutdown();
    selectCalls = 0;
    const failingWave = Array.from({ length: 12 }, () =>
      redis.service.refreshNow("manual")
    );
    const settled = await Promise.allSettled(failingWave);
    expect(reader.calls).toBe(1);
    expect(selectCalls).toBe(1);
    expect(settled.every((entry) => entry.status === "rejected")).toBe(true);
    for (const entry of settled) {
      if (entry.status === "rejected") {
        expect(entry.reason).toBeInstanceOf(Error);
        expect((entry.reason as Error).message).toMatch(/fail-closed/);
      }
    }
    expect(redis.service.providerStatus).toBe("ERROR");
    expect(redis.service.lastError).toBeInstanceOf(Error);
    expect(await redis.service.resolveFeatureFlags()).toEqual({});
  });

  it("single-flights concurrent FeatureFlagService.initialize refreshes", async () => {
    const reader = new ArmedStaticReader();
    const redis = await bootRedis({
      prefix: "loadinit",
      reader,
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const repoAny = redis.featureRepository as any;
    const originalSelect = repoAny.select.bind(redis.featureRepository);
    let selectCalls = 0;
    repoAny.select = (...args: any[]) => {
      selectCalls += 1;
      return originalSelect(...args);
    };

    const armed = reader.arm();
    const wave = Array.from({ length: 10 }, () =>
      redis.service.initialize({
        reader,
        repository: redis.featureRepository,
        cacheTtlMs: 0,
      })
    );
    await armed.waitStarted();
    expect(selectCalls).toBe(0);
    armed.release();
    const initialized = await Promise.all(wave);
    expect(reader.calls).toBe(1);
    expect(selectCalls).toBe(1);
    for (const result of initialized) {
      expect(result.client).toBe(reader);
      expect(result.config.cacheTtlMs).toBe(0);
      expect(result.config.reader).toBe(reader);
    }
    expect(redis.service.providerStatus).toBe("READY");
    expect(await redis.service.resolveFeatureFlags()).toEqual({
      envFlag: true,
      alpha: true,
    });
  });

  it("single-flights concurrent FeatureFlagRuntime.invalidate calls over real OFREP HTTP", async () => {
    const server = await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
      { key: "beta", value: false, reason: "DISABLED" },
    ]);
    const provider = ofrep(server);
    const events: any[] = [];
    FeatureFlagRuntime.subscribe((event) => events.push(event));
    const engine = (await FeatureFlagRuntime.configure({
      provider,
      keys: ["alpha", "beta"],
      ttlMs: 60_000,
    })) as FeatureFlagEngine;
    expect(server.requests).toHaveLength(2);

    const invalidationEvents = () =>
      events.filter(
        (event) =>
          event.type === "refresh" && event.reason === "invalidation"
      ).length;

    server.setFlag({ key: "alpha", value: false, reason: "DISABLED" });
    server.setFlag({ key: "beta", value: true, reason: "STATIC" });
    const beforeFirst = invalidationEvents();
    await Promise.all(
      Array.from({ length: 20 }, () => FeatureFlagRuntime.invalidate())
    );
    expect(server.requests).toHaveLength(4);
    expect(invalidationEvents()).toBe(beforeFirst + 1);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    expect(engine.getBooleanValue("beta", false)).toBe(true);
    expect(engine.snapshot().alpha).toMatchObject({ value: false });
    expect(engine.snapshot().beta).toMatchObject({ value: true });

    server.setFailure({ status: 500 });
    const beforeFailure = invalidationEvents();
    await expect(
      Promise.all(
        Array.from({ length: 20 }, () => FeatureFlagRuntime.invalidate())
      )
    ).resolves.toHaveLength(20);
    expect(server.requests).toHaveLength(6);
    expect(invalidationEvents()).toBe(beforeFailure + 1);
    expect(engine.getBooleanDetails("alpha", true)).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(engine.getBooleanDetails("beta", false)).toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
  });
});
