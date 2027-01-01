import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  ControlEventBuffer,
  SubscriptionBuffer,
  resolveWaitTimeout,
  waitForEvents,
} from "../../../src/control";
import type { ControlEventCursorEvent } from "../../../src/control";

async function expectControlError(
  promise: Promise<unknown>,
  code: string
): Promise<ControlError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ControlError);
    expect((error as ControlError).controlCode).toBe(code);
    return error as ControlError;
  }
  throw new Error(`expected rejection with ${code}`);
}

describe("control subscriptions and event buffer", () => {
  it("publishes events with monotonic e_<n> cursors and exposes defaults", () => {
    const buffer = new ControlEventBuffer<{ n: number }>({ now: () => 500 });
    expect(buffer.bufferLimit).toBe(256);
    expect(buffer.ttl).toBe(300000);
    expect(buffer.size).toBe(0);
    expect(buffer.latestSeq).toBe(0);
    expect(buffer.latestCursor()).toBe("e_0");
    expect(SubscriptionBuffer).toBe(ControlEventBuffer);

    const first = buffer.publish("created", { n: 1 });
    expect(first).toEqual({
      cursor: "e_1",
      seq: 1,
      name: "created",
      payload: { n: 1 },
      timestamp: 500,
    });
    const second = buffer.publish("updated");
    expect(second).toEqual({
      cursor: "e_2",
      seq: 2,
      name: "updated",
      timestamp: 500,
    });
    expect(second).not.toHaveProperty("payload");
    expect(buffer.latestSeq).toBe(2);
    expect(buffer.latestCursor()).toBe("e_2");
    expect(buffer.size).toBe(2);
  });

  it("validates constructor options and publish inputs", () => {
    expect(() => new ControlEventBuffer({ bufferSize: 0 })).toThrow(ControlError);
    expect(() => new ControlEventBuffer({ bufferSize: -1 })).toThrow(ControlError);
    expect(() => new ControlEventBuffer({ bufferSize: 1.5 })).toThrow(ControlError);
    expect(() => new ControlEventBuffer({ ttlMs: 0 })).toThrow(ControlError);
    expect(() => new ControlEventBuffer({ ttlMs: -10 })).toThrow(ControlError);

    const buffer = new ControlEventBuffer();
    expect(() => buffer.publish("")).toThrow(ControlError);
    expect(() => buffer.publish("   ")).toThrow(ControlError);
    expect(() => buffer.publish("ok", undefined, Number.NaN)).toThrow(ControlError);
    expect(() =>
      buffer.publish("ok", undefined, Number.POSITIVE_INFINITY)
    ).toThrow(ControlError);
    expect(() => buffer.listen(null as unknown as () => void)).toThrow(
      ControlError
    );
  });

  it("replays events after a cursor and pages with limit/hasMore", () => {
    const buffer = new ControlEventBuffer();
    buffer.publish("a");
    buffer.publish("b");
    buffer.publish("c");

    expect(buffer.read().events.map((event) => event.name)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(buffer.read().cursor).toBe("e_3");
    expect(buffer.read({ after: "e_1" }).events.map((event) => event.seq)).toEqual([
      2, 3,
    ]);
    expect(buffer.read({ after: "e_3" })).toEqual({
      events: [],
      cursor: "e_3",
      hasMore: false,
      truncated: false,
    });

    const firstPage = buffer.read({ limit: 1 });
    expect(firstPage.events.map((event) => event.name)).toEqual(["a"]);
    expect(firstPage.cursor).toBe("e_1");
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.truncated).toBe(false);

    const secondPage = buffer.read({ after: firstPage.cursor, limit: 1 });
    expect(secondPage.events.map((event) => event.name)).toEqual(["b"]);
    expect(secondPage.cursor).toBe("e_2");
    expect(secondPage.hasMore).toBe(true);

    const thirdPage = buffer.read({ after: secondPage.cursor, limit: 1 });
    expect(thirdPage.events.map((event) => event.name)).toEqual(["c"]);
    expect(thirdPage.cursor).toBe("e_3");
    expect(thirdPage.hasMore).toBe(false);

    expect(() => buffer.read({ after: "bad" })).toThrow(ControlError);
    expect(() => buffer.read({ after: "e_99" })).toThrow(ControlError);
    expect(() => buffer.read({ limit: 0 })).toThrow(ControlError);
    expect(() => buffer.read({ limit: 1.5 })).toThrow(ControlError);
  });

  it("evicts older events in a bounded buffer and reports truncation", () => {
    const buffer = new ControlEventBuffer({ bufferSize: 2 });
    buffer.publish("a");
    buffer.publish("b");
    buffer.publish("c");
    expect(buffer.size).toBe(2);
    expect(buffer.latestSeq).toBe(3);

    const all = buffer.read();
    expect(all.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(all.truncated).toBe(false);

    const fromStart = buffer.read({ after: "e_0" });
    expect(fromStart.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(fromStart.truncated).toBe(true);
    expect(fromStart.cursor).toBe("e_3");

    const fromRetainedStart = buffer.read({ after: "e_1" });
    expect(fromRetainedStart.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(fromRetainedStart.truncated).toBe(false);
  });

  it("expires events after the TTL using an injectable clock", () => {
    let now = 1000;
    const buffer = new ControlEventBuffer({ ttlMs: 100, now: () => now });
    buffer.publish("a");
    now = 1050;
    buffer.publish("b");
    now = 1120;

    expect(buffer.size).toBe(1);
    const current = buffer.read();
    expect(current.events.map((event) => event.name)).toEqual(["b"]);
    expect(current.cursor).toBe("e_2");
    expect(current.truncated).toBe(false);

    const fromOld = buffer.read({ after: "e_0" });
    expect(fromOld.events.map((event) => event.name)).toEqual(["b"]);
    expect(fromOld.truncated).toBe(true);
  });

  it("clears events, advances the stream, and notifies listeners", () => {
    const buffer = new ControlEventBuffer();
    let calls = 0;
    const unsubscribe = buffer.listen(() => {
      calls += 1;
    });
    buffer.listen(() => {
      throw new Error("listener failure must be isolated");
    });
    let otherCalls = 0;
    buffer.listen(() => {
      otherCalls += 1;
    });

    buffer.publish("a");
    buffer.publish("b");
    expect(calls).toBe(2);
    expect(otherCalls).toBe(2);

    unsubscribe();
    unsubscribe();
    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(buffer.latestSeq).toBe(2);
    expect(buffer.read().events).toEqual([]);
    const afterClear = buffer.read({ after: "e_0" });
    expect(afterClear.events).toEqual([]);
    expect(afterClear.truncated).toBe(true);
    expect(otherCalls).toBe(3);

    buffer.publish("c");
    expect(calls).toBe(2);
    expect(otherCalls).toBe(4);
    expect(buffer.read().events.map((event) => event.name)).toEqual(["c"]);
  });

  it("resolves wait timeouts with defaults and protocol maximums", () => {
    expect(resolveWaitTimeout(undefined)).toBe(30000);
    expect(resolveWaitTimeout(undefined, {}, 1000)).toBe(1000);
    expect(resolveWaitTimeout(undefined, { maxWaitMs: 5000 })).toBe(5000);
    expect(resolveWaitTimeout(undefined, { maxWaitMs: 5000 }, 1000)).toBe(1000);
    expect(resolveWaitTimeout(500, { maxWaitMs: 120000 })).toBe(500);
    expect(resolveWaitTimeout(120000)).toBe(120000);

    expect(() => resolveWaitTimeout(0)).toThrow(ControlError);
    expect(() => resolveWaitTimeout(-5)).toThrow(ControlError);
    expect(() => resolveWaitTimeout(1.5)).toThrow(ControlError);
    expect(() => resolveWaitTimeout(120001)).toThrow(ControlError);
    expect(() => resolveWaitTimeout(101, { maxWaitMs: 100 })).toThrow(
      ControlError
    );
    expect(() => resolveWaitTimeout(undefined, { maxWaitMs: 0 })).toThrow(
      ControlError
    );
  });

  it("returns immediately when matching events already exist", async () => {
    const buffer = new ControlEventBuffer();
    buffer.publish("a", { n: 1 });
    buffer.publish("b", { n: 2 });
    const result = await waitForEvents(buffer, {
      after: "e_0",
      timeoutMs: 1000,
    });
    expect(result.timedOut).toBe(false);
    expect(result.events.map((event) => event.name)).toEqual(["a", "b"]);
    expect(result.cursor).toBe("e_2");
    expect(result.hasMore).toBe(false);
  });

  it("returns as soon as an event is published", async () => {
    const buffer = new ControlEventBuffer();
    const pending = waitForEvents(buffer, {
      after: buffer.latestCursor(),
      timeoutMs: 1000,
    });
    buffer.publish("changed", { value: 1 });
    const result = await pending;
    expect(result.timedOut).toBe(false);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      seq: 1,
      name: "changed",
      payload: { value: 1 },
      cursor: "e_1",
    });
    expect(result.cursor).toBe("e_1");
  });

  it("filters wait results with a predicate and keeps waiting until matched", async () => {
    const buffer = new ControlEventBuffer<{ n: number }>();
    const pending = waitForEvents(buffer, {
      after: buffer.latestCursor(),
      timeoutMs: 1000,
      predicate: (event) => event.name === "match",
    });
    buffer.publish("other", { n: 1 });
    buffer.publish("match", { n: 2 });
    const result = await pending;
    expect(result.timedOut).toBe(false);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].name).toBe("match");
    expect(result.events[0].payload).toEqual({ n: 2 });
    expect(result.cursor).toBe(result.events[0].cursor);
  });

  it("times out with TIMEOUT, or resolves a timedOut batch when configured", async () => {
    const buffer = new ControlEventBuffer();
    const after = buffer.latestCursor();
    const timerError = await expectControlError(
      waitForEvents(buffer, { after, timeoutMs: 10 }),
      "TIMEOUT"
    );
    expect(timerError.details).toMatchObject({ timeoutMs: 10, after });

    const soft = await waitForEvents(buffer, {
      after,
      timeoutMs: 10,
      throwOnTimeout: false,
    });
    expect(soft).toEqual({
      events: [],
      cursor: after,
      hasMore: false,
      truncated: false,
      timedOut: true,
    });
  });

  it("cancels waits via AbortSignal with CANCELLED", async () => {
    const buffer = new ControlEventBuffer();
    const controller = new AbortController();
    const pending = waitForEvents(buffer, {
      after: buffer.latestCursor(),
      timeoutMs: 1000,
      signal: controller.signal,
    });
    controller.abort();
    await expectControlError(pending, "CANCELLED");

    const preAborted = new AbortController();
    preAborted.abort();
    await expectControlError(
      waitForEvents(buffer, {
        after: buffer.latestCursor(),
        timeoutMs: 1000,
        signal: preAborted.signal,
      }),
      "CANCELLED"
    );
  });

  it("validates waitForEvents arguments and timeout limits", async () => {
    await expectControlError(
      waitForEvents(null as unknown as ControlEventBuffer),
      "VALIDATION"
    );
    const buffer = new ControlEventBuffer();
    await expectControlError(
      waitForEvents(buffer, { timeoutMs: 0 }),
      "VALIDATION"
    );
    await expectControlError(
      waitForEvents(buffer, { timeoutMs: 120001 }),
      "VALIDATION"
    );
    await expectControlError(
      waitForEvents(buffer, { timeoutMs: 101, limits: { maxWaitMs: 100 } }),
      "VALIDATION"
    );
    const result = await waitForEvents(buffer, {
      timeoutMs: 5,
      throwOnTimeout: false,
    });
    expect(result.timedOut).toBe(true);
    expect(result.events).toEqual([]);
    expect(result.events as ControlEventCursorEvent[]).toEqual([]);
  });
});
