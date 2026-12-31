import { jest } from "@jest/globals";
import {
  FEATURE_FLAG_DEFAULT_MAX_STALE_MS,
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
  FeatureFlagRefreshScheduler,
  diffFeatureFlagSnapshots,
  snapshotRecord,
} from "../../src/feature-flags";

describe("feature-flags refresh defaults", () => {
  it("exposes explicit TTL, polling and max-stale defaults", () => {
    expect(FEATURE_FLAG_DEFAULT_TTL_MS).toBe(60_000);
    expect(FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS).toBe(60_000);
    expect(FEATURE_FLAG_DEFAULT_MAX_STALE_MS).toBe(
      FEATURE_FLAG_DEFAULT_TTL_MS
    );
  });
});

describe("feature-flags snapshot diffing", () => {
  it("reports changed, added and removed keys in stable order", () => {
    const diff = diffFeatureFlagSnapshots(
      { alpha: true, beta: false, gamma: { x: 1, y: 2 } },
      { alpha: false, gamma: { y: 2, x: 1 }, delta: true, epsilon: { on: 1 } }
    );
    expect(diff).toEqual({
      changedKeys: ["alpha"],
      addedKeys: ["delta", "epsilon"],
      removedKeys: ["beta"],
      hasChanges: true,
    });
  });

  it("treats key-order-only changes as unchanged", () => {
    const diff = diffFeatureFlagSnapshots(
      { alpha: { a: 1, b: 2 }, beta: true },
      { beta: true, alpha: { b: 2, a: 1 } }
    );
    expect(diff.hasChanges).toBe(false);
    expect(diff.changedKeys).toEqual([]);
    expect(diff.addedKeys).toEqual([]);
    expect(diff.removedKeys).toEqual([]);
  });

  it("normalizes Map and non-object snapshots", () => {
    expect(snapshotRecord(new Map([["alpha", true]]))).toEqual({
      alpha: true,
    });
    expect(snapshotRecord(null)).toEqual({});
    expect(snapshotRecord(["alpha"])).toEqual({});
    expect(snapshotRecord("alpha")).toEqual({});

    const diff = diffFeatureFlagSnapshots(
      new Map([
        ["alpha", true],
        ["beta", true],
      ]),
      new Map([["alpha", false]])
    );
    expect(diff).toEqual({
      changedKeys: ["alpha"],
      addedKeys: [],
      removedKeys: ["beta"],
      hasChanges: true,
    });
  });
});

describe("FeatureFlagRefreshScheduler", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("runs an explicit refresh, records timing and emits a JSON-safe refresh event", async () => {
    const refresh = jest.fn(async () => "snapshot");
    const onEvent = jest.fn();
    const received: any[] = [];
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh,
      provider: "test-provider",
      onEvent,
    });
    const unsubscribe = scheduler.subscribe((event) => received.push(event));

    expect(scheduler.interval).toBe(FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS);
    expect(scheduler.isRunning).toBe(false);

    await scheduler.refresh("manual");

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(scheduler.lastRefreshAt).toEqual(expect.any(Number));
    expect(scheduler.lastError).toBeUndefined();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      type: "refresh",
      provider: "test-provider",
      reason: "manual",
      refreshedAt: scheduler.lastRefreshAt,
    });
    expect(JSON.parse(JSON.stringify(received[0]))).toEqual(received[0]);

    unsubscribe();
    await scheduler.refresh("manual");
    expect(received).toHaveLength(1);
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("polls on the configured interval and stops cleanly", async () => {
    jest.useFakeTimers();
    const refresh = jest.fn(async () => undefined);
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh,
      intervalMs: 1_000,
    });
    expect(scheduler.interval).toBe(1_000);

    scheduler.start();
    scheduler.start();
    expect(scheduler.isRunning).toBe(true);
    expect(refresh).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledTimes(3);

    scheduler.stop();
    expect(scheduler.isRunning).toBe(false);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("supports autoStart and an immediate initial refresh", async () => {
    jest.useFakeTimers();
    const refresh = jest.fn(async () => undefined);
    const events: any[] = [];
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh,
      autoStart: true,
      immediate: true,
      provider: "auto",
    });
    scheduler.subscribe((event) => events.push(event));

    expect(scheduler.interval).toBe(FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS);
    expect(scheduler.isRunning).toBe(true);

    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events[0]).toMatchObject({
      type: "refresh",
      reason: "initialize",
      provider: "auto",
    });

    await jest.advanceTimersByTimeAsync(
      FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS
    );
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(events[1]).toMatchObject({
      type: "refresh",
      reason: "poll",
      provider: "auto",
    });

    scheduler.close();
    expect(scheduler.isRunning).toBe(false);
    await jest.advanceTimersByTimeAsync(
      FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS
    );
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("falls back to the default interval for non-positive values", () => {
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh: async () => undefined,
      intervalMs: 0,
    });
    expect(scheduler.interval).toBe(FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS);
    scheduler.close();
  });

  it("emits change events with added/changed/removed keys after the initial baseline", async () => {
    let snapshot: Record<string, unknown> = { alpha: true, beta: true };
    const refresh = jest.fn(async () => undefined);
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh,
      provider: "snapshot-provider",
      snapshot: () => snapshot,
    });
    const events: any[] = [];
    scheduler.subscribe((event) => events.push(event));

    await scheduler.refresh("initialize");
    expect(events.map((event) => event.type)).toEqual(["refresh"]);

    snapshot = { alpha: false, gamma: true };
    await scheduler.refresh("poll");
    expect(events.map((event) => event.type)).toEqual([
      "refresh",
      "refresh",
      "change",
    ]);
    expect(events[2]).toEqual({
      type: "change",
      provider: "snapshot-provider",
      reason: "poll",
      changedKeys: ["alpha"],
      addedKeys: ["gamma"],
      removedKeys: ["beta"],
      refreshedAt: scheduler.lastRefreshAt,
    });
    expect(JSON.parse(JSON.stringify(events[2]))).toEqual(events[2]);

    await scheduler.refresh("poll");
    expect(events.filter((event) => event.type === "change")).toHaveLength(1);
  });

  it("deduplicates concurrent refresh triggers into one in-flight call", async () => {
    let release!: () => void;
    const refresh = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const scheduler = new FeatureFlagRefreshScheduler({ refresh });
    const events: any[] = [];
    scheduler.subscribe((event) => events.push(event));

    const first = scheduler.refresh("manual");
    const second = scheduler.refresh("poll");
    const third = scheduler.refresh("ttl-expired");

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(refresh).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([first, second, third]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0].reason).toBe("manual");
  });

  it("emits error events, reports onError and keeps the polling loop alive after timer failures", async () => {
    jest.useFakeTimers();
    let attempts = 0;
    const failure = new Error("poll boom");
    const onError = jest.fn();
    const events: any[] = [];
    const refresh = jest.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw failure;
    });
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh,
      intervalMs: 100,
      provider: "flaky",
      onError,
    });
    scheduler.subscribe((event) => events.push(event));
    scheduler.start();

    await jest.advanceTimersByTimeAsync(100);
    await jest.advanceTimersByTimeAsync(0);

    expect(attempts).toBe(1);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(scheduler.lastError).toBe(failure);
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "flaky",
      reason: "poll",
      error: "poll boom",
    });
    expect(JSON.parse(JSON.stringify(errorEvent))).toEqual(errorEvent);

    await jest.advanceTimersByTimeAsync(100);
    await jest.advanceTimersByTimeAsync(0);

    expect(attempts).toBe(2);
    expect(scheduler.lastError).toBeUndefined();
    expect(
      events.filter((event) => event.type === "refresh")
    ).toHaveLength(1);

    scheduler.stop();
  });

  it("propagates explicit refresh rejections after emitting the error event", async () => {
    const failure = new Error("manual boom");
    const onError = jest.fn();
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh: async () => {
        throw failure;
      },
      provider: "manual-flaky",
      onError,
    });
    const events: any[] = [];
    scheduler.subscribe((event) => events.push(event));

    await expect(scheduler.refresh("invalidation")).rejects.toThrow(
      "manual boom"
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: "error",
        provider: "manual-flaky",
        reason: "invalidation",
        error: "manual boom",
      }),
    ]);
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it("isolates throwing observers and clears listeners on close", async () => {
    const events: any[] = [];
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh: async () => undefined,
      provider: "isolated",
      onEvent: () => {
        throw new Error("observer boom");
      },
    });
    scheduler.subscribe(() => {
      throw new Error("listener boom");
    });
    scheduler.subscribe((event) => events.push(event));

    await scheduler.refresh();

    expect(events).toHaveLength(1);
    expect(events[0].reason).toBe("manual");

    scheduler.close();
    await scheduler.refresh();
    expect(events).toHaveLength(1);
  });

  it("sanitizes and truncates secret-bearing refresh errors in emitted error events", async () => {
    const failure = new Error(
      `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`
    );
    const events: any[] = [];
    const scheduler = new FeatureFlagRefreshScheduler({
      refresh: async () => {
        throw failure;
      },
      provider: "secret-flaky",
    });
    scheduler.subscribe((event) => events.push(event));

    await expect(scheduler.refresh("manual")).rejects.toBe(failure);
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toMatchObject({
      type: "error",
      provider: "secret-flaky",
      reason: "manual",
    });
    expect(errorEvent.error).toContain("//[REDACTED]@flags.example.com");
    expect(errorEvent.error).toContain("token=[REDACTED]");
    expect(errorEvent.error).toContain("secret=[REDACTED]");
    expect(errorEvent.error).toContain("other=ok");
    expect(errorEvent.error).not.toContain("user:pass");
    expect(errorEvent.error).not.toContain("abc");
    expect(errorEvent.error).not.toContain("xyz");
    expect(errorEvent.error.length).toBeLessThanOrEqual(240);
  });
});
