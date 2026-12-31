import { jest } from "@jest/globals";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  FeatureFlagService,
} from "../../src/feature-flags";

beforeEach(() => Injectables.setRegistry(Injectables.clone()));

type Row = Record<string, any>;

function createFeatureRepository(initial: Row[]) {
  let rows = initial.map((row) => ({ ...row }));
  return {
    rows: () => rows.map((row) => ({ ...row })),
    setRows(next: Row[]) {
      rows = next.map((row) => ({ ...row }));
    },
    select() {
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
    fail: false,
  };
  const provider = {
    metadata: { name: "engine-test" },
    async resolveEvaluation(key: string) {
      state.calls[key] = (state.calls[key] ?? 0) + 1;
      if (state.fail) throw new Error("provider unavailable");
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

describe("FeatureFlagEngine refresh notification contract", () => {
  it("emits plain refresh/change/error events and honors unsubscribe", async () => {
    const { provider, state } = createEngineProvider({
      alpha: true,
      beta: true,
    });
    const engine = new FeatureFlagEngine({
      provider: provider as any,
      keys: ["alpha", "beta"],
    });
    const all: any[] = [];
    const refreshEvents: any[] = [];
    const changeEvents: any[] = [];
    const unsubscribeAll = engine.subscribe((event) => all.push(event));
    const unsubscribeRefresh = engine.onRefresh((event) =>
      refreshEvents.push(event)
    );
    const unsubscribeChange = engine.onChange((event) =>
      changeEvents.push(event)
    );

    await engine.initialize();
    expect(all.map((event) => event.type)).toEqual(["refresh"]);
    expect(all[0]).toMatchObject({
      type: "refresh",
      provider: "engine-test",
      reason: "initialize",
    });
    expect(refreshEvents).toHaveLength(1);
    expect(changeEvents).toHaveLength(0);
    expect(JSON.parse(JSON.stringify(all[0]))).toEqual(all[0]);

    state.registry = { alpha: false };
    await engine.refresh(undefined, "manual");
    expect(all.map((event) => event.type)).toEqual([
      "refresh",
      "refresh",
      "change",
    ]);
    const change = all[2];
    expect(change).toMatchObject({
      type: "change",
      provider: "engine-test",
      reason: "manual",
      changedKeys: ["alpha", "beta"],
      addedKeys: [],
      removedKeys: [],
    });
    expect(changeEvents).toEqual([change]);
    expect(JSON.parse(JSON.stringify(change))).toEqual(change);

    state.fail = true;
    await engine.refresh(undefined, "manual");
    const errorEvent = all.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "engine-test",
      reason: "manual",
      error: "provider unavailable",
    });
    expect(all.some((event) => event.type === "refresh" && event.stale)).toBe(
      true
    );
    expect(JSON.parse(JSON.stringify(errorEvent))).toEqual(errorEvent);
    expect(engine.lastError).toBeInstanceOf(Error);

    const beforeUnsubscribe = all.length;
    const refreshBefore = refreshEvents.length;
    const changeBefore = changeEvents.length;
    unsubscribeAll();
    unsubscribeRefresh();
    unsubscribeChange();
    await engine.refresh(undefined, "manual");
    expect(all).toHaveLength(beforeUnsubscribe);
    expect(refreshEvents).toHaveLength(refreshBefore);
    expect(changeEvents).toHaveLength(changeBefore);
  });
});

describe("FeatureFlagRuntime refresh notification contract", () => {
  afterEach(() => {
    FeatureFlagRuntime.reset();
    jest.useRealTimers();
  });

  it("forwards engine refresh/change/error events and honors unsubscribe helpers", async () => {
    const { provider, state } = createEngineProvider({ alpha: true });
    const events: any[] = [];
    const refreshEvents: any[] = [];
    const changeEvents: any[] = [];
    const listenerEvents: any[] = [];
    const unsubscribe = FeatureFlagRuntime.subscribe((event) =>
      events.push(event)
    );
    const unsubscribeRefresh = FeatureFlagRuntime.onRefresh((event) =>
      refreshEvents.push(event)
    );
    const unsubscribeChange = FeatureFlagRuntime.onChange((event) =>
      changeEvents.push(event)
    );
    const unsubscribeAdd = FeatureFlagRuntime.addListener((event) =>
      listenerEvents.push(event)
    );

    await FeatureFlagRuntime.configure({
      provider: provider as any,
      keys: ["alpha"],
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "refresh",
      provider: "engine-test",
      reason: "initialize",
    });
    expect(refreshEvents).toHaveLength(1);
    expect(changeEvents).toHaveLength(0);
    expect(listenerEvents).toHaveLength(1);

    state.registry.alpha = false;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    expect(events.map((event) => event.type)).toEqual([
      "refresh",
      "refresh",
      "change",
    ]);
    expect(changeEvents).toHaveLength(1);
    expect(changeEvents[0]).toMatchObject({
      type: "change",
      provider: "engine-test",
      reason: "manual",
      changedKeys: ["alpha"],
      addedKeys: [],
      removedKeys: [],
    });
    expect(JSON.parse(JSON.stringify(changeEvents[0]))).toEqual(
      changeEvents[0]
    );

    state.fail = true;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "engine-test",
      reason: "manual",
      error: "provider unavailable",
    });
    expect(JSON.parse(JSON.stringify(errorEvent))).toEqual(errorEvent);
    expect(listenerEvents).toHaveLength(events.length);

    const count = events.length;
    const refreshCount = refreshEvents.length;
    const changeCount = changeEvents.length;
    unsubscribe();
    unsubscribeRefresh();
    unsubscribeChange();
    unsubscribeAdd();
    state.fail = false;
    await FeatureFlagRuntime.refresh(undefined, "manual");
    expect(events).toHaveLength(count);
    expect(refreshEvents).toHaveLength(refreshCount);
    expect(changeEvents).toHaveLength(changeCount);
    expect(listenerEvents).toHaveLength(count);
  });

  it("forwards polling: true and pollIntervalMs from configure to the engine", async () => {
    jest.useFakeTimers();
    const { provider, state } = createEngineProvider({ alpha: true });
    await FeatureFlagRuntime.configure({
      provider: provider as any,
      keys: ["alpha"],
      polling: true,
      pollIntervalMs: 4_000,
      ttlMs: 60_000,
    });

    const engine = FeatureFlagRuntime.client() as FeatureFlagEngine;
    expect(engine.isPolling).toBe(true);
    expect(state.calls.alpha).toBe(1);

    state.registry.alpha = false;
    await jest.advanceTimersByTimeAsync(4_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(state.calls.alpha).toBe(2);
    expect(engine.getBooleanValue("alpha", true)).toBe(false);
  });

  it("forwards sanitized errors from the startPolling fallback without native client events", async () => {
    jest.useFakeTimers();
    const failure = new Error(
      `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
    );
    const client = {
      metadata: { domain: "polling", name: "polling-secret" },
      refresh: jest.fn(async () => {
        throw failure;
      }),
      getBooleanValue: () => false,
    };
    const events: any[] = [];
    FeatureFlagRuntime.subscribe((event) => events.push(event));
    FeatureFlagRuntime.useClient(client as any, {
      polling: true,
      pollIntervalMs: 100,
    });

    await jest.advanceTimersByTimeAsync(100);
    await jest.advanceTimersByTimeAsync(0);

    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "polling-secret",
      reason: "poll",
    });
    expect(errorEvent.error).toContain("//[REDACTED]@flags.example.com");
    expect(errorEvent.error).toContain("token=[REDACTED]");
    expect(errorEvent.error).toContain("secret=[REDACTED]");
    expect(errorEvent.error).toContain("other=ok");
    expect(errorEvent.error).not.toContain("user:pass");
    expect(errorEvent.error).not.toContain("abc");
    expect(errorEvent.error).not.toContain("xyz");
    expect(errorEvent.error.length).toBeLessThanOrEqual(240);
    FeatureFlagRuntime.stopPolling();
  });
});

describe("FeatureFlagService refresh notification contract", () => {
  it("emits refresh then change events on snapshot changes and honors unsubscribe", async () => {
    const repository = createFeatureRepository([
      { key: "alpha", enabled: true, config: true },
    ]);
    const service = new FeatureFlagService();
    await service.initialize({
      reader: new StaticReader({}),
      repository: repository as any,
    });

    const events: any[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));

    repository.setRows([{ key: "alpha", enabled: false, config: false }]);
    await service.refreshNow("manual");
    expect(events.map((event) => event.type)).toEqual(["refresh", "change"]);
    expect(events[0]).toMatchObject({
      type: "refresh",
      provider: "decaf-feature-flag-service",
      reason: "manual",
    });
    expect(events[1]).toMatchObject({
      type: "change",
      provider: "decaf-feature-flag-service",
      reason: "manual",
      changedKeys: ["alpha"],
      addedKeys: [],
      removedKeys: [],
    });
    for (const event of events) {
      expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    }

    unsubscribe();
    await service.refreshNow("manual");
    expect(events).toHaveLength(2);
  });
});
