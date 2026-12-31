import { jest } from "@jest/globals";
import {
  FEATURE_FLAG_INVALIDATION_CHANNEL,
  FeatureFlagRuntime,
  RedisPubSubInvalidation,
  SharedRepositoryInvalidation,
  type FeatureFlagInvalidationAdapter,
  type FeatureFlagInvalidationEvent,
  type FeatureFlagInvalidationListener,
  type FeatureFlagInvalidationUnsubscribe,
} from "../../src/feature-flags";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function mutableProvider(initial: Record<string, unknown>) {
  const state = {
    registry: { ...initial } as Record<string, unknown>,
  };
  const provider = {
    metadata: { name: "mutable-test" },
    async resolveEvaluation(key: string) {
      return { value: state.registry[key], reason: "STATIC" as const };
    },
    async resolveBooleanEvaluation(key: string, defaultValue: boolean) {
      const value = state.registry[key];
      return typeof value === "boolean"
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveStringEvaluation(key: string, defaultValue: string) {
      const value = state.registry[key];
      return typeof value === "string"
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveNumberEvaluation(key: string, defaultValue: number) {
      const value = state.registry[key];
      return typeof value === "number" && Number.isFinite(value)
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveObjectEvaluation<T>(key: string, defaultValue: T) {
      const value = state.registry[key];
      return value && typeof value === "object"
        ? { value: value as T, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
  };
  return { provider, state };
}

class FakeInvalidationAdapter implements FeatureFlagInvalidationAdapter {
  readonly name: string;
  running = false;
  startCalls = 0;
  stopCalls = 0;
  published: Array<string[] | undefined> = [];
  listeners = new Set<FeatureFlagInvalidationListener>();
  lastInvalidationAt?: number;

  constructor(name = "fake-invalidation") {
    this.name = name;
  }

  async start(): Promise<void> {
    this.startCalls += 1;
    this.running = true;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.running = false;
  }

  subscribe(
    listener: FeatureFlagInvalidationListener
  ): FeatureFlagInvalidationUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async publish(keys?: string[]): Promise<void> {
    this.published.push(keys ? [...keys] : undefined);
  }

  emit(keys?: string[], origin = "remote"): void {
    const event: FeatureFlagInvalidationEvent = {
      source: this.name,
      reason: "invalidation",
      at: Date.now(),
      keys,
      origin,
    };
    this.lastInvalidationAt = event.at;
    for (const listener of [...this.listeners]) listener(event);
  }
}

function createFakeRedisClient() {
  const client: any = {
    isOpen: false,
    subscribed: [] as string[],
    unsubscribed: [] as string[],
    published: [] as Array<{ channel: string; message: string }>,
    messageListener: undefined as
      | ((message: string, channel?: string) => void)
      | undefined,
  };
  client.connect = jest.fn(async () => {
    client.isOpen = true;
  });
  client.quit = jest.fn(async () => {
    client.isOpen = false;
  });
  client.disconnect = jest.fn(async () => {
    client.isOpen = false;
  });
  client.subscribe = jest.fn(
    async (
      channel: string,
      listener: (message: string, channel?: string) => void
    ) => {
      client.subscribed.push(channel);
      client.messageListener = listener;
    }
  );
  client.unsubscribe = jest.fn(async (channel?: string) => {
    client.unsubscribed.push(channel ?? "");
  });
  client.publish = jest.fn(async (channel: string, message: string) => {
    client.published.push({ channel, message });
    return 1;
  });
  client.on = jest.fn();
  client.deliver = (message: string, channel?: string) =>
    client.messageListener?.(message, channel);
  return client;
}

describe("SharedRepositoryInvalidation", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("defaults the interval to 60_000 and bounds it by min(intervalMs, ttlMs)", () => {
    expect(new SharedRepositoryInvalidation({}).interval).toBe(60_000);
    expect(
      new SharedRepositoryInvalidation(
        {},
        { intervalMs: 90_000, ttlMs: 30_000 }
      ).interval
    ).toBe(30_000);
    expect(
      new SharedRepositoryInvalidation(
        {},
        { intervalMs: 10_000, ttlMs: 60_000 }
      ).interval
    ).toBe(10_000);
    expect(
      new SharedRepositoryInvalidation(
        {},
        { intervalMs: 10_000, ttlMs: 0 }
      ).interval
    ).toBe(10_000);
    expect(
      new SharedRepositoryInvalidation(
        {},
        { intervalMs: 0, ttlMs: 5_000 }
      ).interval
    ).toBe(60_000);
  });

  it("detects shared snapshot changes, emits sorted key diffs and ignores unchanged snapshots", async () => {
    jest.useFakeTimers();
    let snapshot: Record<string, unknown> = {
      alpha: true,
      beta: false,
      gamma: { x: 1 },
    };
    const source = {
      snapshot: jest.fn(async () => JSON.parse(JSON.stringify(snapshot))),
    };
    const events: FeatureFlagInvalidationEvent[] = [];
    const adapter = new SharedRepositoryInvalidation(source, {
      intervalMs: 1_000,
      ttlMs: 5_000,
      onInvalidate: (event) => events.push(event),
    });
    const listener = jest.fn();
    adapter.subscribe(listener);

    await adapter.start();
    expect(adapter.running).toBe(true);
    expect(source.snapshot).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1_000);
    expect(events).toHaveLength(0);
    expect(listener).not.toHaveBeenCalled();

    snapshot = { alpha: false, gamma: { x: 2 }, delta: true };
    await jest.advanceTimersByTimeAsync(1_000);
    expect(events).toHaveLength(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(events[0]).toMatchObject({
      source: "shared-repository",
      reason: "invalidation",
      keys: ["alpha", "beta", "delta", "gamma"],
    });
    expect(adapter.lastInvalidatedAt).toBe(events[0].at);
    expect(adapter.lastCheckedAt).toEqual(expect.any(Number));

    await jest.advanceTimersByTimeAsync(2_000);
    expect(events).toHaveLength(1);

    await adapter.stop();
    expect(adapter.running).toBe(false);
    snapshot = { alpha: true };
    await jest.advanceTimersByTimeAsync(5_000);
    expect(events).toHaveLength(1);
  });

  it("detects revision changes within min(intervalMs, ttlMs) and reports no keys for revision sources", async () => {
    jest.useFakeTimers();
    let revision: string | number = "r1";
    const events: FeatureFlagInvalidationEvent[] = [];
    const adapter = new SharedRepositoryInvalidation(
      { revision: async () => revision },
      {
        intervalMs: 5_000,
        ttlMs: 1_000,
        onInvalidate: (event) => events.push(event),
      }
    );
    expect(adapter.interval).toBe(1_000);

    await adapter.start();
    await jest.advanceTimersByTimeAsync(999);
    expect(events).toHaveLength(0);

    revision = "r2";
    await jest.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "shared-repository",
      reason: "invalidation",
    });
    expect(events[0].keys).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1_000);
    expect(events).toHaveLength(1);
    await adapter.stop();
  });

  it("prefers fingerprint and supports explicit check() booleans", async () => {
    let fingerprint = "f1";
    const adapter = new SharedRepositoryInvalidation(
      {
        fingerprint: async () => fingerprint,
        revision: async () => "ignored-revision",
      },
      { intervalMs: 60_000, ttlMs: 60_000 }
    );
    await adapter.start();
    await expect(adapter.check()).resolves.toBe(false);

    fingerprint = "f2";
    await expect(adapter.check()).resolves.toBe(true);
    await expect(adapter.check()).resolves.toBe(false);
    await adapter.stop();
  });

  it("reports source errors via onError without throwing and recovers once the source returns", async () => {
    const errors: unknown[] = [];
    let fail = true;
    let snapshot = { alpha: true };
    const adapter = new SharedRepositoryInvalidation(
      {
        snapshot: async () => {
          if (fail) throw new Error("repo down");
          return { ...snapshot };
        },
      },
      {
        intervalMs: 60_000,
        onError: (error) => errors.push(error),
      }
    );

    await expect(adapter.start()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("repo down");
    expect(adapter.running).toBe(true);

    await expect(adapter.check()).resolves.toBe(false);
    expect(errors).toHaveLength(2);

    fail = false;
    await expect(adapter.check()).resolves.toBe(false);
    snapshot = { alpha: false };
    const events: FeatureFlagInvalidationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await expect(adapter.check()).resolves.toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].keys).toEqual(["alpha"]);
    await adapter.stop();
  });

  it("reports a missing source method through onError", async () => {
    const errors: unknown[] = [];
    const adapter = new SharedRepositoryInvalidation(
      {} as never,
      {
        intervalMs: 60_000,
        onError: (error) => errors.push(error),
      }
    );
    await expect(adapter.start()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("must expose");
    await adapter.stop();
  });
});

describe("RedisPubSubInvalidation", () => {
  it("subscribes to the default channel and publishes a notification payload with origin and keys", async () => {
    const subscriber = createFakeRedisClient();
    const publisher = createFakeRedisClient();
    const adapter = new RedisPubSubInvalidation({
      subscriber,
      publisher,
      instanceId: "instance-a",
    });

    expect(adapter.channel).toBe(FEATURE_FLAG_INVALIDATION_CHANNEL);
    expect(adapter.instanceId).toBe("instance-a");

    await adapter.start();
    expect(adapter.running).toBe(true);
    expect(subscriber.subscribe).toHaveBeenCalledWith(
      FEATURE_FLAG_INVALIDATION_CHANNEL,
      expect.any(Function)
    );
    expect(subscriber.connect).not.toHaveBeenCalled();

    await adapter.publish(["alpha", "beta"]);
    expect(publisher.published).toHaveLength(1);
    expect(publisher.published[0].channel).toBe(
      FEATURE_FLAG_INVALIDATION_CHANNEL
    );
    const payload = JSON.parse(publisher.published[0].message);
    expect(payload).toEqual({
      type: "invalidation",
      source: "redis-pubsub",
      reason: "invalidation",
      origin: "instance-a",
      keys: ["alpha", "beta"],
      at: expect.any(Number),
    });

    await adapter.stop();
    expect(adapter.running).toBe(false);
    expect(subscriber.unsubscribe).toHaveBeenCalledWith(
      FEATURE_FLAG_INVALIDATION_CHANNEL
    );
    expect(subscriber.quit).not.toHaveBeenCalled();
    expect(publisher.quit).not.toHaveBeenCalled();
  });

  it("honors custom channel, origin and optional keys", async () => {
    const subscriber = createFakeRedisClient();
    const publisher = createFakeRedisClient();
    const adapter = new RedisPubSubInvalidation({
      subscriber,
      publisher,
      instanceId: "instance-a",
      origin: "node-x",
      channel: "custom-channel",
    });

    const listener = jest.fn();
    adapter.subscribe(listener);
    await adapter.start();
    expect(subscriber.subscribed).toEqual(["custom-channel"]);

    subscriber.deliver(JSON.stringify({ origin: "node-x", keys: ["alpha"] }));
    subscriber.deliver(
      JSON.stringify({ origin: "instance-a", keys: ["alpha"] })
    );
    expect(listener).not.toHaveBeenCalled();

    await adapter.publish();
    const payload = JSON.parse(publisher.published[0].message);
    expect(payload).toMatchObject({ origin: "node-x" });
    expect(payload).not.toHaveProperty("channel");
    expect(payload).not.toHaveProperty("keys");
    await adapter.stop();
  });

  it("emits incoming external messages and ignores own-instance, malformed and empty messages", async () => {
    const subscriber = createFakeRedisClient();
    const publisher = createFakeRedisClient();
    const onInvalidate = jest.fn();
    const listener = jest.fn();
    const adapter = new RedisPubSubInvalidation({
      subscriber,
      publisher,
      instanceId: "instance-a",
      onInvalidate,
    });
    adapter.subscribe(listener);

    await adapter.start();
    subscriber.deliver("not-json");
    subscriber.deliver("null");
    subscriber.deliver("[]");
    subscriber.deliver(JSON.stringify({ origin: "instance-a", keys: ["alpha"] }));
    expect(listener).not.toHaveBeenCalled();
    expect(onInvalidate).not.toHaveBeenCalled();

    subscriber.deliver(
      JSON.stringify({
        source: "redis-pubsub",
        reason: "invalidation",
        origin: "instance-b",
        keys: ["alpha", 42, "beta"],
        at: 123,
      })
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({
      source: "redis-pubsub",
      reason: "invalidation",
      at: 123,
      keys: ["alpha", "beta"],
      origin: "instance-b",
    });
    expect(adapter.lastInvalidatedAt).toBe(123);

    subscriber.deliver(JSON.stringify({ keys: ["gamma"] }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1][0]).toMatchObject({
      source: "redis-pubsub",
      reason: "invalidation",
      keys: ["gamma"],
    });
    expect(listener.mock.calls[1][0].origin).toBeUndefined();
    await adapter.stop();
  });

  it("uses clientFactory lazily, connects clients and quits owned clients on stop", async () => {
    const created: any[] = [];
    const factory = jest.fn(async () => {
      const client = createFakeRedisClient();
      created.push(client);
      return client;
    });
    const adapter = new RedisPubSubInvalidation({
      clientFactory: factory,
      channel: "factory-channel",
    });

    await adapter.start();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(created[0].connect).toHaveBeenCalledTimes(1);
    expect(created[1].connect).toHaveBeenCalledTimes(1);
    expect(created[0].subscribed).toEqual(["factory-channel"]);

    await adapter.publish(["alpha"]);
    expect(created[1].published).toHaveLength(1);

    await adapter.stop();
    expect(created[0].unsubscribe).toHaveBeenCalledWith("factory-channel");
    expect(created[0].quit).toHaveBeenCalledTimes(1);
    expect(created[1].quit).toHaveBeenCalledTimes(1);
  });

  it("reports start and publish failures through onError and rejects", async () => {
    const badSubscriber = createFakeRedisClient();
    badSubscriber.subscribe = jest.fn(async () => {
      throw new Error("subscribe failed");
    });
    const startErrors: unknown[] = [];
    const failingStart = new RedisPubSubInvalidation({
      subscriber: badSubscriber,
      publisher: createFakeRedisClient(),
      onError: (error) => startErrors.push(error),
    });

    await expect(failingStart.start()).rejects.toThrow("subscribe failed");
    expect(failingStart.running).toBe(false);
    expect(startErrors).toHaveLength(1);
    expect(badSubscriber.unsubscribe).toHaveBeenCalledWith(
      FEATURE_FLAG_INVALIDATION_CHANNEL
    );

    const publisher = createFakeRedisClient();
    publisher.publish = jest.fn(async () => {
      throw new Error("publish failed");
    });
    const publishErrors: unknown[] = [];
    const failingPublish = new RedisPubSubInvalidation({
      subscriber: createFakeRedisClient(),
      publisher,
      onError: (error) => publishErrors.push(error),
    });
    await failingPublish.start();
    await expect(failingPublish.publish(["alpha"])).rejects.toThrow(
      "publish failed"
    );
    expect(publishErrors).toHaveLength(1);
    await failingPublish.stop();
  });

  it("delivers published invalidations to a second adapter instance while ignoring own messages", async () => {
    const aSub = createFakeRedisClient();
    const aPub = createFakeRedisClient();
    const bSub = createFakeRedisClient();
    const bPub = createFakeRedisClient();
    aPub.publish = jest.fn(async (channel: string, message: string) => {
      aSub.deliver(message, channel);
      bSub.deliver(message, channel);
      return 1;
    });
    const receivedA = jest.fn();
    const receivedB = jest.fn();
    const adapterA = new RedisPubSubInvalidation({
      instanceId: "instance-a",
      subscriber: aSub,
      publisher: aPub,
    });
    const adapterB = new RedisPubSubInvalidation({
      instanceId: "instance-b",
      subscriber: bSub,
      publisher: bPub,
    });
    adapterA.subscribe(receivedA);
    adapterB.subscribe(receivedB);

    await adapterA.start();
    await adapterB.start();
    await adapterA.publish(["alpha"]);

    expect(receivedA).not.toHaveBeenCalled();
    expect(receivedB).toHaveBeenCalledTimes(1);
    expect(receivedB.mock.calls[0][0]).toMatchObject({
      source: "redis-pubsub",
      reason: "invalidation",
      origin: "instance-a",
      keys: ["alpha"],
    });
    await adapterA.stop();
    await adapterB.stop();
  });
});

describe("FeatureFlagRuntime invalidation wiring", () => {
  afterEach(() => {
    FeatureFlagRuntime.reset();
    jest.useRealTimers();
  });

  it("attachInvalidation refreshes the active engine with reason invalidation and detach stops the adapter", async () => {
    const { provider, state } = mutableProvider({ alpha: true });
    const events: Array<Record<string, unknown>> = [];
    FeatureFlagRuntime.subscribe((event) =>
      events.push(event as unknown as Record<string, unknown>)
    );
    await FeatureFlagRuntime.configure({
      provider: provider as never,
      keys: ["alpha"],
    });
    const adapter = new FakeInvalidationAdapter();
    const detach = FeatureFlagRuntime.attachInvalidation(adapter);

    expect(adapter.startCalls).toBe(1);
    expect(adapter.running).toBe(true);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([adapter]);
    expect(FeatureFlagRuntime.attachInvalidation(adapter)).toBe(detach);

    state.registry.alpha = false;
    adapter.emit(["alpha"], "instance-b");
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === "refresh" && event.reason === "invalidation"
      )
    );
    expect(
      FeatureFlagRuntime.client().getBooleanValue("alpha", true)
    ).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "change" &&
          event.reason === "invalidation" &&
          Array.isArray(event.changedKeys) &&
          (event.changedKeys as string[]).includes("alpha")
      )
    ).toBe(true);

    detach();
    expect(adapter.stopCalls).toBe(1);
    expect(adapter.running).toBe(false);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
    expect(adapter.listeners.size).toBe(0);

    state.registry.alpha = true;
    adapter.emit(["alpha"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      FeatureFlagRuntime.client().getBooleanValue("alpha", false)
    ).toBe(false);
  });

  it("publishes runtime change events to attached adapters but does not echo invalidation-triggered changes", async () => {
    const { provider, state } = mutableProvider({ alpha: true });
    const events: Array<Record<string, unknown>> = [];
    FeatureFlagRuntime.subscribe((event) =>
      events.push(event as unknown as Record<string, unknown>)
    );
    await FeatureFlagRuntime.configure({
      provider: provider as never,
      keys: ["alpha"],
    });
    const adapter = new FakeInvalidationAdapter();
    FeatureFlagRuntime.attachInvalidation(adapter);

    state.registry.alpha = false;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    await waitFor(() => adapter.published.length === 1);
    expect(adapter.published[0]).toEqual(["alpha"]);

    adapter.published = [];
    state.registry.alpha = true;
    adapter.emit(["alpha"], "instance-b");
    await waitFor(
      () =>
        FeatureFlagRuntime.client().getBooleanValue("alpha", false) === true
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(adapter.published).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === "refresh" && event.reason === "invalidation"
      )
    ).toBe(true);
  });

  it("keeps evaluation working when adapters throw on start or publish", async () => {
    const { provider, state } = mutableProvider({ alpha: true });
    const events: Array<Record<string, unknown>> = [];
    FeatureFlagRuntime.subscribe((event) =>
      events.push(event as unknown as Record<string, unknown>)
    );
    await FeatureFlagRuntime.configure({
      provider: provider as never,
      keys: ["alpha"],
    });

    const badStart = new FakeInvalidationAdapter("bad-start");
    badStart.start = async () => {
      throw new Error("start failed");
    };
    const badPublish = new FakeInvalidationAdapter("bad-publish");
    badPublish.publish = async () => {
      throw new Error("publish failed");
    };
    FeatureFlagRuntime.attachInvalidation(badStart);
    FeatureFlagRuntime.attachInvalidation(badPublish);
    await waitFor(() =>
      events.some(
        (event) => event.type === "error" && event.error === "start failed"
      )
    );
    expect(
      FeatureFlagRuntime.client().getBooleanValue("alpha", false)
    ).toBe(true);

    state.registry.alpha = false;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    expect(
      FeatureFlagRuntime.client().getBooleanValue("alpha", true)
    ).toBe(false);
    await waitFor(() =>
      events.some(
        (event) => event.type === "error" && event.error === "publish failed"
      )
    );
  });

  it("publishes runtime changes through a Redis adapter and invalidates another adapter instance", async () => {
    const aSub = createFakeRedisClient();
    const aPub = createFakeRedisClient();
    const bSub = createFakeRedisClient();
    const bPub = createFakeRedisClient();
    const broker = (channel: string, message: string) => {
      aSub.deliver(message, channel);
      bSub.deliver(message, channel);
    };
    aPub.publish = jest.fn(async (channel: string, message: string) => {
      broker(channel, message);
      return 1;
    });
    const adapterA = new RedisPubSubInvalidation({
      instanceId: "instance-a",
      subscriber: aSub,
      publisher: aPub,
    });
    const adapterB = new RedisPubSubInvalidation({
      instanceId: "instance-b",
      subscriber: bSub,
      publisher: bPub,
    });
    const receivedB = jest.fn();
    adapterB.subscribe(receivedB);
    await adapterB.start();

    const { provider, state } = mutableProvider({ alpha: true });
    await FeatureFlagRuntime.configure({
      provider: provider as never,
      keys: ["alpha"],
    });
    FeatureFlagRuntime.attachInvalidation(adapterA);

    state.registry.alpha = false;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    await waitFor(() => receivedB.mock.calls.length === 1);
    expect(receivedB.mock.calls[0][0]).toMatchObject({
      source: "redis-pubsub",
      reason: "invalidation",
      origin: "instance-a",
      keys: ["alpha"],
    });
    expect(aPub.publish).toHaveBeenCalledTimes(1);
    expect(aPub.publish.mock.calls[0][0]).toBe(
      FEATURE_FLAG_INVALIDATION_CHANNEL
    );

    FeatureFlagRuntime.reset();
    expect(adapterA.running).toBe(false);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
    expect(aSub.unsubscribe).toHaveBeenCalledWith(
      FEATURE_FLAG_INVALIDATION_CHANNEL
    );
    await adapterB.stop();
  });

  it("reset detaches/stops adapters and cleans up provider event subscriptions", async () => {
    const unsubscribe = jest.fn();
    const stop = jest.fn();
    const subscribe = jest.fn(() => unsubscribe);
    const provider = {
      metadata: { name: "sub-provider" },
      subscribe,
      stop,
      async resolveEvaluation() {
        return { value: true, reason: "STATIC" as const };
      },
      async resolveBooleanEvaluation() {
        return { value: true, reason: "STATIC" as const };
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
    await FeatureFlagRuntime.configure({
      provider: provider as never,
      keys: ["alpha"],
    });
    const adapter = new FakeInvalidationAdapter();
    const detach = FeatureFlagRuntime.attachInvalidation(adapter);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(adapter.running).toBe(true);

    FeatureFlagRuntime.reset();
    expect(adapter.stopCalls).toBe(1);
    expect(adapter.running).toBe(false);
    expect(FeatureFlagRuntime.invalidationAdapters()).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);

    detach();
    expect(adapter.stopCalls).toBe(1);
  });
});
