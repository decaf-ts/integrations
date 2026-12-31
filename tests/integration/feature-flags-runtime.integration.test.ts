/**
 * @module integrations/tests/integration/feature-flags-runtime
 * @summary FeatureFlagRuntime/FeatureFlagEngine integration coverage.
 * @description Runs the runtime against a real HTTP OFREP stub, a real Redis
 * repository, real SharedRepositoryInvalidation and real Redis pub/sub
 * invalidation, covering configure/useClient/register/context/snapshot,
 * subscription error isolation, provider cleanup, polling, invalidation
 * adapters and reset.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  OfrepProvider,
  RedisPubSubInvalidation,
  RepositoryFeatureFlagProvider,
  SharedRepositoryInvalidation,
  type FeatureFlagInvalidationAdapter,
} from "../../src/feature-flags";
import { OfrepTestServer } from "../helpers/ofrep/server";
import {
  cleanupFeatureFlagRedisResources,
  setupFeatureFlagRedisService,
  StaticFeatureFlagReader,
  type FeatureFlagRedisResources,
} from "../helpers/feature-flags/redis-service";
import { resolveRedisUrl } from "../helpers/redis";
import { createBarrier, sleep, waitFor } from "../helpers/feature-flags/async";

jest.setTimeout(60_000);

describe("FeatureFlagRuntime over a real OFREP HTTP server", () => {
  let server: OfrepTestServer | undefined;
  let providers: OfrepProvider[] = [];
  let activeRedis: FeatureFlagRedisResources[] = [];

  async function startServer(
    flags: Array<{ key: string; value: unknown; reason?: string }>
  ): Promise<OfrepTestServer> {
    server = new OfrepTestServer({ flags });
    await server.start();
    return server;
  }

  function provider(options: Record<string, unknown> = {}): OfrepProvider {
    const instance = new OfrepProvider({
      baseUrl: server!.baseUrl,
      ...options,
    });
    providers.push(instance);
    return instance;
  }

  async function bootRedis(
    options: Parameters<typeof setupFeatureFlagRedisService>[0] = {}
  ): Promise<FeatureFlagRedisResources> {
    const resources = await setupFeatureFlagRedisService(options);
    activeRedis.push(resources);
    return resources;
  }

  beforeEach(() => {
    Injectables.setRegistry(Injectables.clone());
  });

  afterEach(async () => {
    FeatureFlagRuntime.reset();
    const runningProviders = providers;
    providers = [];
    await Promise.allSettled(
      runningProviders.map((instance) => instance.shutdown())
    );
    if (server) {
      await server.stop();
      server = undefined;
    }
    const redis = activeRedis;
    activeRedis = [];
    for (const resources of redis) {
      await cleanupFeatureFlagRedisResources(resources);
    }
    jest.restoreAllMocks();
  });

  it("configures an engine, honors pending/registered keys, context, snapshot and useClient", async () => {
    const ofrep = await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
      { key: "beta", value: false, reason: "DISABLED" },
      { key: "registeredKey", value: true, reason: "STATIC" },
      { key: "laterFlag", value: true, reason: "STATIC" },
      { key: "clientFlag", value: true, reason: "STATIC" },
    ]);
    const events: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    FeatureFlagRuntime.register("registeredKey");

    const client = (await FeatureFlagRuntime.configure({
      provider: provider(),
      keys: ["alpha", "beta"],
      domain: "runtime-integration",
      ttlMs: 60_000,
    })) as FeatureFlagEngine;

    expect(FeatureFlagRuntime.client()).toBe(client);
    expect(client.metadata).toEqual({ domain: "runtime-integration" });
    expect(client.providerStatus).toBe("READY");
    expect(client.getBooleanValue("alpha", false)).toBe(true);
    expect(client.getBooleanValue("beta", true)).toBe(false);
    expect(client.getBooleanValue("registeredKey", false)).toBe(true);
    expect(events.some((event) => event.type === "refresh")).toBe(true);
    expect(client.registeredKeys()).toEqual(
      expect.arrayContaining(["alpha", "beta", "registeredKey"])
    );

    const snapshot = client.snapshot();
    expect(snapshot.alpha).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "STATIC",
    });
    expect(snapshot.beta).toMatchObject({
      flagKey: "beta",
      value: false,
    });

    await client.setContext({ targetingKey: "user-1" });
    expect(FeatureFlagRuntime.context()).toEqual({
      targetingKey: "user-1",
    });
    const lastRequest = ofrep.requests[ofrep.requests.length - 1];
    expect(lastRequest.context).toEqual({ targetingKey: "user-1" });

    FeatureFlagRuntime.register("laterFlag");
    await FeatureFlagRuntime.refresh({ targetingKey: "user-1" }, "manual");
    expect(client.getBooleanValue("laterFlag", false)).toBe(true);
    expect(client.snapshot().laterFlag).toMatchObject({ value: true });
    expect(FeatureFlagRuntime.context()).toEqual({
      targetingKey: "user-1",
    });

    const directEngine = new FeatureFlagEngine({
      provider: new EnvironmentFeatureFlagProvider({
        registry: { clientFlag: true },
      }),
    });
    await directEngine.initialize();
    FeatureFlagRuntime.register("clientFlag");
    const used = FeatureFlagRuntime.useClient(directEngine);
    expect(used).toBe(directEngine);
    expect(FeatureFlagRuntime.client()).toBe(directEngine);
    expect(directEngine.registeredKeys()).toContain("clientFlag");
    expect(directEngine.getBooleanValue("clientFlag", false)).toBe(true);
    unsubscribe();
  });

  it("isolates throwing subscribers and exposes onRefresh/onChange/addListener filters", async () => {
    await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
      { key: "beta", value: true, reason: "STATIC" },
    ]);
    const all: any[] = [];
    const refresh: any[] = [];
    const change: any[] = [];
    const added: any[] = [];
    FeatureFlagRuntime.subscribe(() => {
      throw new Error("listener must not break dispatch");
    });
    const offAll = FeatureFlagRuntime.subscribe((event) => all.push(event));
    const offRefresh = FeatureFlagRuntime.onRefresh((event) =>
      refresh.push(event)
    );
    const offChange = FeatureFlagRuntime.onChange((event) => change.push(event));
    const offAdded = FeatureFlagRuntime.addListener((event) =>
      added.push(event)
    );

    const engine = (await FeatureFlagRuntime.configure({
      provider: provider(),
      keys: ["alpha", "beta"],
      ttlMs: 60_000,
    })) as FeatureFlagEngine;

    server!.setFlag({ key: "alpha", value: false, reason: "DISABLED" });
    await FeatureFlagRuntime.invalidate();

    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    expect(all.some((event) => event.type === "refresh")).toBe(true);
    expect(
      all.some(
        (event) =>
          event.type === "refresh" && event.reason === "invalidation"
      )
    ).toBe(true);
    const changeEvent = all.find((event) => event.type === "change");
    expect(changeEvent).toMatchObject({
      type: "change",
      provider: "ofrep",
      reason: "invalidation",
      changedKeys: ["alpha"],
      addedKeys: [],
      removedKeys: [],
    });
    expect(refresh.every((event) => event.type === "refresh")).toBe(true);
    expect(change).toEqual([changeEvent]);
    expect(added.length).toBe(all.length);

    const beforeUnsubscribe = all.length;
    offAll();
    offRefresh();
    offChange();
    offAdded();
    await FeatureFlagRuntime.refresh();
    expect(all).toHaveLength(beforeUnsubscribe);
  });

  it("attaches and cleans up provider events on reset", async () => {
    await startServer([{ key: "alpha", value: true, reason: "STATIC" }]);
    const unsubscribe = jest.fn();
    const stop = jest.fn();
    const subscribableProvider = {
      metadata: { name: "subscribable" },
      subscribe: (listener: (event: unknown) => void) => {
        expect(typeof listener).toBe("function");
        return unsubscribe;
      },
      stop,
      resolveBooleanEvaluation: async () => ({
        value: true,
        reason: "STATIC" as const,
      }),
      resolveStringEvaluation: async (_key: string, defaultValue: string) => ({
        value: defaultValue,
        reason: "DEFAULT" as const,
      }),
      resolveNumberEvaluation: async (_key: string, defaultValue: number) => ({
        value: defaultValue,
        reason: "DEFAULT" as const,
      }),
      resolveObjectEvaluation: async (
        _key: string,
        defaultValue: unknown
      ) => ({ value: defaultValue, reason: "DEFAULT" as const }),
      resolveEvaluation: async () => ({ value: true, reason: "STATIC" as const }),
    };
    await FeatureFlagRuntime.configure({
      provider: subscribableProvider as any,
      keys: ["alpha"],
    });
    expect(FeatureFlagRuntime.client().getBooleanValue("alpha", false)).toBe(
      true
    );

    FeatureFlagRuntime.reset();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
  });

  it("starts, stops and closes real OFREP polling with no leaked timers", async () => {
    await startServer([{ key: "alpha", value: true, reason: "STATIC" }]);
    const events: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    const engine = (await FeatureFlagRuntime.configure({
      provider: provider(),
      keys: ["alpha"],
      polling: true,
      pollIntervalMs: 100,
      ttlMs: 60_000,
    })) as FeatureFlagEngine;
    expect(engine.isPolling).toBe(true);

    await waitFor(
      () =>
        events.some(
          (event) => event.type === "refresh" && event.reason === "poll"
        ),
      5_000
    );
    FeatureFlagRuntime.stopPolling();
    expect(engine.isPolling).toBe(false);
    const pollCount = events.filter(
      (event) => event.type === "refresh" && event.reason === "poll"
    ).length;
    await sleep(150);
    expect(
      events.filter(
        (event) => event.type === "refresh" && event.reason === "poll"
      ).length
    ).toBe(pollCount);

    await engine.close();
    expect(engine.providerStatus).toBe("NOT_READY");
    expect(engine.snapshot()).toEqual({});
    unsubscribe();
  });

  it("attaches SharedRepositoryInvalidation over a real repository and detaches idempotently", async () => {
    const redis = await bootRedis({
      prefix: "rtrinv",
      reader: new StaticFeatureFlagReader({}),
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const repositoryProvider = new RepositoryFeatureFlagProvider(
      { resolveFeatureFlags: () => redis.service.resolveFeatureFlags() },
      { ttlMs: 0 }
    );
    const engine = (await FeatureFlagRuntime.configure({
      provider: repositoryProvider,
      keys: ["alpha"],
      ttlMs: 60_000,
    })) as FeatureFlagEngine;
    expect(engine.getBooleanValue("alpha", false)).toBe(true);

    const events: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    const adapter = new SharedRepositoryInvalidation(
      () => redis.service.snapshot(),
      { intervalMs: 60_000, ttlMs: 60_000 }
    );
    const detachFirst = FeatureFlagRuntime.attachInvalidation(adapter);
    const detachSecond = FeatureFlagRuntime.attachInvalidation(adapter);
    expect(detachSecond).toBe(detachFirst);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([adapter]);
    await waitFor(() => adapter.running && adapter.lastCheckedAt !== undefined);

    const row = await redis.featureRepository.findOneBy("key", "alpha");
    await redis.service.update(
      Object.assign(row, { enabled: false, config: false })
    );
    await expect(adapter.check()).resolves.toBe(true);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === "refresh" && event.reason === "invalidation"
        ),
      5_000
    );
    expect(engine.getBooleanValue("alpha", true)).toBe(false);

    detachFirst();
    expect(adapter.running).toBe(false);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
    await expect(adapter.check()).resolves.toBe(false);
    unsubscribe();
  });

  it("bridges real Redis pub/sub invalidation and publishes keys through the runtime", async () => {
    const url = await resolveRedisUrl();
    const redis = await bootRedis({
      prefix: "rtpubsub",
      reader: new StaticFeatureFlagReader({}),
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const channel = `decaf:feature-flags:test:${randomUUID()}`;
    const sender = new RedisPubSubInvalidation({
      url,
      channel,
      instanceId: "sender-instance",
    });
    const receiver = new RedisPubSubInvalidation({
      url,
      channel,
      instanceId: "receiver-instance",
    });
    await receiver.start();
    await sender.start();
    try {
      const repositoryProvider = new RepositoryFeatureFlagProvider(
        { resolveFeatureFlags: () => redis.service.resolveFeatureFlags() },
        { ttlMs: 0 }
      );
      const engine = (await FeatureFlagRuntime.configure({
        provider: repositoryProvider,
        keys: ["alpha"],
        ttlMs: 60_000,
      })) as FeatureFlagEngine;
      const events: any[] = [];
      const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
        events.push(event)
      );

      const detachReceiver = FeatureFlagRuntime.attachInvalidation(receiver);
      const detachSender = FeatureFlagRuntime.attachInvalidation(sender);
      expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([
        receiver,
        sender,
      ]);

      const row = await redis.featureRepository.findOneBy("key", "alpha");
      await redis.service.update(
        Object.assign(row, { enabled: false, config: false })
      );
      await FeatureFlagRuntime.publishInvalidation(["alpha"]);
      await waitFor(
        () =>
          typeof receiver.lastInvalidationAt === "number" &&
          events.some(
            (event) =>
              event.type === "refresh" && event.reason === "invalidation"
          ),
        5_000
      );
      expect(engine.getBooleanValue("alpha", true)).toBe(false);
      expect(typeof sender.lastInvalidationAt).toBe("number");

      detachReceiver();
      detachSender();
      expect(receiver.running).toBe(false);
      expect(sender.running).toBe(false);
      expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
      unsubscribe();
    } finally {
      await receiver.stop();
      await sender.stop();
    }
  });

  it("isolates invalidation adapter start, refresh and publish errors", async () => {
    const events: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    let listener: ((event: any) => void) | undefined;
    const flakyAdapter: FeatureFlagInvalidationAdapter & {
      emit: () => void;
    } = {
      name: "flaky-adapter",
      running: false,
      start() {
        this.running = true;
        throw new Error("adapter start boom");
      },
      stop() {
        this.running = false;
      },
      subscribe(callback) {
        listener = callback as any;
        return () => {
          listener = undefined;
        };
      },
      async publish() {
        throw new Error("adapter publish boom");
      },
      emit() {
        listener?.({
          source: "flaky-adapter",
          reason: "invalidation",
          at: Date.now(),
          keys: ["alpha"],
        });
      },
    };
    const detach = FeatureFlagRuntime.attachInvalidation(flakyAdapter);
    expect(
      events.some(
        (event) =>
          event.type === "error" &&
          event.provider === "flaky-adapter" &&
          /adapter start boom/.test(event.error)
      )
    ).toBe(true);

    FeatureFlagRuntime.useClient({
      metadata: { domain: "failing-client", name: "failing-client" },
      providerStatus: "READY",
      getBooleanValue: () => false,
      getBooleanDetails: () => ({
        flagKey: "alpha",
        value: false,
        reason: "ERROR",
        errorCode: "GENERAL",
      }),
      getStringValue: () => "",
      getStringDetails: () => ({
        flagKey: "alpha",
        value: "",
        reason: "ERROR",
      }),
      getNumberValue: () => 0,
      getNumberDetails: () => ({
        flagKey: "alpha",
        value: 0,
        reason: "ERROR",
      }),
      getObjectValue: () => ({}),
      getObjectDetails: () => ({
        flagKey: "alpha",
        value: {},
        reason: "ERROR",
      }),
      subscribe: () => () => undefined,
      refresh: async () => {
        throw new Error("refresh boom");
      },
    } as any);
    flakyAdapter.emit();
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === "error" &&
            event.provider === "flaky-adapter" &&
            /refresh boom/.test(event.error)
        ),
      3_000
    );

    await expect(
      FeatureFlagRuntime.publishInvalidation(["alpha"])
    ).resolves.toBeUndefined();
    expect(
      events.some(
        (event) =>
          event.type === "error" &&
          event.provider === "flaky-adapter" &&
          /adapter publish boom/.test(event.error)
      )
    ).toBe(true);

    detach();
    expect(flakyAdapter.running).toBe(false);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
    unsubscribe();
  });

  it("reset clears client, listeners, pending keys and re-creates a fresh environment engine", async () => {
    await startServer([{ key: "alpha", value: true, reason: "STATIC" }]);
    const events: any[] = [];
    FeatureFlagRuntime.subscribe((event) => events.push(event));
    await FeatureFlagRuntime.configure({
      provider: provider(),
      keys: ["alpha"],
      domain: "reset-test",
    });
    FeatureFlagRuntime.register("pendingOnly");
    expect(
      (FeatureFlagRuntime.client() as FeatureFlagEngine).registeredKeys()
    ).toContain("pendingOnly");

    FeatureFlagRuntime.reset();
    expect(FeatureFlagRuntime.context()).toEqual({});
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);

    const fresh = FeatureFlagRuntime.withEnvironment();
    expect(fresh).toBeInstanceOf(FeatureFlagEngine);
    expect(fresh.providerStatus).toBe("READY");
    expect(fresh.registeredKeys()).toEqual([]);
    expect(fresh.isPolling).toBe(false);
    const before = events.length;
    await FeatureFlagRuntime.refresh();
    // Old listeners were cleared by reset; the environment engine has native
    // subscribe support so refresh does not echo to runtime listeners either.
    expect(events).toHaveLength(before);
  });

  it("supports concurrent engine refresh through a real barrier-controlled OFREP fetch", async () => {
    const ofrep = await startServer([
      { key: "alpha", value: true, reason: "STATIC" },
    ]);
    const barrier = createBarrier();
    let fetchCalls = 0;
    let gateNext = false;
    let gatedCalls = 0;
    const fetchImpl = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      fetchCalls += 1;
      if (gateNext) {
        gatedCalls += 1;
        if (gatedCalls === 1) await barrier.promise;
      }
      return fetch(input, init);
    }) as typeof fetch;
    const controlled = provider({ fetchImpl });
    const engine = new FeatureFlagEngine({
      provider: controlled,
      keys: ["alpha"],
      ttlMs: 60_000,
    });
    await engine.initialize();
    expect(fetchCalls).toBe(1);
    expect(engine.getBooleanValue("alpha", false)).toBe(true);

    ofrep.setFlag({ key: "alpha", value: false, reason: "DISABLED" });
    gateNext = true;
    const refreshes = Array.from({ length: 12 }, () =>
      engine.refresh(undefined, "manual")
    );
    await waitFor(() => gatedCalls === 1, 3_000);
    barrier.open();
    await Promise.all(refreshes);
    expect(gatedCalls).toBe(1);
    expect(fetchCalls).toBe(2);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
    await engine.close();
  });
});
