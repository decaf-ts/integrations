import {
  DEFAULT_CONTROL_LIMITS,
  DEFAULT_SUBSCRIPTION_BUFFER_SIZE,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_SUBSCRIPTION_BUFFER_SIZE,
  MAX_SUBSCRIPTION_TTL_MS,
  type ControlLimits,
} from "./constants";
import { controlError } from "./errors";
import { createEventCursor, parseEventCursor } from "./handles";
import type {
  ControlCursor,
  ControlEventCursorEvent,
  ControlSubscriptionBatch,
  ControlSubscriptionOptions,
  ControlSubscriptionReadOptions,
  ControlSubscriptionWaitOptions,
} from "./types";

function validatePositiveInteger(
  value: unknown,
  name: string,
  options: { allowZero?: boolean; max?: number } = {}
): number {
  if (
    !Number.isInteger(value) ||
    (options.allowZero ? (value as number) < 0 : (value as number) <= 0)
  ) {
    throw controlError(
      "VALIDATION",
      `${name} must be a ${options.allowZero ? "non-negative" : "positive"} integer`
    );
  }
  if (options.max !== undefined && (value as number) > options.max) {
    throw controlError(
      "VALIDATION",
      `${name} exceeds maximum (${options.max})`,
      { [name]: value, max: options.max }
    );
  }
  return value as number;
}

/**
 * @description Bounded, time-limited event buffer with cursor reads and waiters.
 * @template T Event payload type.
 * @summary Retains published events up to a configured buffer size (capped at
 * {@link MAX_SUBSCRIPTION_BUFFER_SIZE}) and TTL (capped at
 * {@link MAX_SUBSCRIPTION_TTL_MS}), assigns monotonic event cursors, notifies
 * listeners on publish/clear, and supports cursor-based reads with truncation
 * tracking.
 *
 * @class ControlEventBuffer
 * @memberOf module:integrations.control
 */
export class ControlEventBuffer<T = unknown> {
  private readonly bufferSize: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private events: ControlEventCursorEvent<T>[] = [];
  private seq = 0;
  private evictedUpTo = 0;
  private readonly listeners = new Set<() => void>();

  /**
   * @description Creates an event buffer.
   * @param {ControlSubscriptionOptions} [options] Buffer size, TTL, and clock source.
   * @throws {ControlError} With code `VALIDATION` when size or TTL is invalid.
   */
  constructor(options: ControlSubscriptionOptions = {}) {
    this.bufferSize = validatePositiveInteger(
      options.bufferSize ?? DEFAULT_SUBSCRIPTION_BUFFER_SIZE,
      "bufferSize",
      { max: MAX_SUBSCRIPTION_BUFFER_SIZE }
    );
    this.ttlMs = validatePositiveInteger(
      options.ttlMs ?? DEFAULT_SUBSCRIPTION_TTL_MS,
      "ttlMs",
      { max: MAX_SUBSCRIPTION_TTL_MS }
    );
    this.now = options.now ?? Date.now;
  }

  /**
   * @description Current number of retained events after pruning expired entries.
   * @returns {number} Retained event count.
   */
  get size(): number {
    this.prune();
    return this.events.length;
  }

  /**
   * @description Configured maximum retained event count.
   * @returns {number} Buffer capacity.
   */
  get bufferLimit(): number {
    return this.bufferSize;
  }

  /**
   * @description Configured event time-to-live in milliseconds.
   * @returns {number} TTL in milliseconds.
   */
  get ttl(): number {
    return this.ttlMs;
  }

  /**
   * @description Sequence number of the most recently published event.
   * @returns {number} Latest event sequence.
   */
  get latestSeq(): number {
    return this.seq;
  }

  /**
   * @description Returns the cursor for the latest event sequence.
   * @returns {ControlCursor} Event cursor in the `e_<seq>` format.
   */
  latestCursor(): ControlCursor {
    return createEventCursor(this.seq);
  }

  private prune(): void {
    if (this.ttlMs <= 0) return;
    const cutoff = this.now() - this.ttlMs;
    while (this.events.length > 0 && this.events[0].timestamp < cutoff) {
      const removed = this.events.shift() as ControlEventCursorEvent<T>;
      this.evictedUpTo = Math.max(this.evictedUpTo, removed.seq);
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        continue;
      }
    }
  }

  /**
   * @description Publishes an event into the buffer.
   * @param {string} name Non-empty event name.
   * @param {T} [payload] Optional event payload.
   * @param {number} [timestamp] Optional finite epoch timestamp; defaults to the clock.
   * @returns {ControlEventCursorEvent<T>} Published event record.
   * @throws {ControlError} With code `VALIDATION` for invalid name or timestamp.
   */
  publish(
    name: string,
    payload?: T,
    timestamp?: number
  ): ControlEventCursorEvent<T> {
    if (typeof name !== "string" || name.trim().length === 0) {
      throw controlError("VALIDATION", "event name must be a non-empty string");
    }
    if (
      timestamp !== undefined &&
      (typeof timestamp !== "number" || !Number.isFinite(timestamp))
    ) {
      throw controlError("VALIDATION", "event timestamp must be a finite number");
    }
    this.prune();
    this.seq += 1;
    const event: ControlEventCursorEvent<T> = {
      cursor: createEventCursor(this.seq),
      seq: this.seq,
      name,
      timestamp: timestamp ?? this.now(),
    };
    if (payload !== undefined) event.payload = payload;
    this.events.push(event);
    while (this.events.length > this.bufferSize) {
      const removed = this.events.shift() as ControlEventCursorEvent<T>;
      this.evictedUpTo = Math.max(this.evictedUpTo, removed.seq);
    }
    this.notify();
    return event;
  }

  /**
   * @description Reads retained events after an optional cursor.
   * @param {ControlSubscriptionReadOptions} [options] Cursor and page limit.
   * @returns {ControlSubscriptionBatch<T>} Read batch with cursor, has-more, and
   * truncation flags.
   * @throws {ControlError} With code `VALIDATION` for invalid cursor or limit.
   */
  read(options: ControlSubscriptionReadOptions = {}): ControlSubscriptionBatch<T> {
    this.prune();
    let afterSeq: number | undefined;
    if (options.after !== undefined) {
      afterSeq = parseEventCursor(options.after);
      if (afterSeq > this.seq) {
        throw controlError("VALIDATION", "event cursor is ahead of the event stream", {
          after: options.after,
        });
      }
    }
    let limit: number | undefined;
    if (options.limit !== undefined) {
      limit = validatePositiveInteger(options.limit, "limit");
    }
    const retained =
      afterSeq === undefined
        ? [...this.events]
        : this.events.filter((event) => event.seq > afterSeq);
    const truncated = afterSeq !== undefined && afterSeq < this.evictedUpTo;
    let events = retained;
    let hasMore = false;
    if (limit !== undefined && events.length > limit) {
      events = events.slice(0, limit);
      hasMore = true;
    }
    const cursor =
      events.length > 0
        ? events[events.length - 1].cursor
        : options.after ?? this.latestCursor();
    return { events, cursor, hasMore, truncated };
  }

  /**
   * @description Subscribes to buffer publish and clear notifications.
   * @param {function(): void} listener Notification callback.
   * @returns {function(): void} Idempotent unsubscribe callback.
   * @throws {ControlError} With code `VALIDATION` when listener is not a function.
   */
  listen(listener: () => void): () => void {
    if (typeof listener !== "function") {
      throw controlError("VALIDATION", "event listener must be a function");
    }
    this.listeners.add(listener);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.listeners.delete(listener);
    };
  }

  /**
   * @description Clears retained events and marks all previous sequences evicted.
   * @returns {void}
   */
  clear(): void {
    const removedThrough = this.seq;
    this.events = [];
    this.evictedUpTo = Math.max(this.evictedUpTo, removedThrough);
    this.notify();
  }
}

/**
 * @description Alias of {@link ControlEventBuffer}.
 * @summary Convenience export for creating event subscription buffers.
 *
 * @constant
 * @type {Function}
 * @memberOf module:integrations.control
 */
export const SubscriptionBuffer = ControlEventBuffer;

/**
 * @description Resolves and validates a wait timeout against protocol limits.
 * @param {number | undefined} timeoutMs Requested timeout in milliseconds.
 * @param {Partial<ControlLimits>} [limits] Optional limit overrides.
 * @param {number} [defaultMs] Default timeout when none is requested.
 * @returns {number} Effective timeout in milliseconds.
 * @throws {ControlError} With code `VALIDATION` for invalid or excessive timeouts.
 * @function resolveWaitTimeout
 * @memberOf module:integrations.control
 */
export function resolveWaitTimeout(
  timeoutMs: number | undefined,
  limits: Partial<ControlLimits> = {},
  defaultMs: number = DEFAULT_WAIT_TIMEOUT_MS
): number {
  const maxWaitMs = limits.maxWaitMs ?? DEFAULT_CONTROL_LIMITS.maxWaitMs;
  if (!Number.isInteger(maxWaitMs) || maxWaitMs <= 0) {
    throw controlError("VALIDATION", "maxWaitMs must be a positive integer");
  }
  if (timeoutMs === undefined) {
    return Math.min(defaultMs, maxWaitMs);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw controlError("VALIDATION", "timeoutMs must be a positive integer", {
      timeoutMs,
    });
  }
  if (timeoutMs > maxWaitMs) {
    throw controlError(
      "VALIDATION",
      `timeoutMs exceeds maxWaitMs (${maxWaitMs})`,
      { timeoutMs, maxWaitMs }
    );
  }
  return timeoutMs;
}

/**
 * @description Waits for matching events in a buffer.
 * @summary Returns immediately when matching events already exist, otherwise
 * listens for publishes until a matching event arrives, the timeout elapses, or
 * the abort signal fires. Optionally filters events with a predicate.
 *
 * @template T Event payload type.
 * @param {ControlEventBuffer<T>} buffer Event buffer to wait on.
 * @param {ControlSubscriptionWaitOptions<T>} [options] Wait options.
 * @returns {Promise<ControlSubscriptionBatch<T> & { timedOut: boolean }>} Matched
 * event batch with timeout indicator.
 * @throws {ControlError} With code `VALIDATION` for invalid inputs,
 * `CANCELLED` on abort, or `TIMEOUT` when timeout throwing is enabled.
 * @function waitForEvents
 * @memberOf module:integrations.control
 */
export async function waitForEvents<T = unknown>(
  buffer: ControlEventBuffer<T>,
  options: ControlSubscriptionWaitOptions<T> = {}
): Promise<ControlSubscriptionBatch<T> & { timedOut: boolean }> {
  if (!buffer || typeof buffer.read !== "function" || typeof buffer.listen !== "function") {
    throw controlError("VALIDATION", "waitForEvents requires an event buffer");
  }
  const timeoutMs = resolveWaitTimeout(options.timeoutMs, options.limits);
  const after = options.after ?? buffer.latestCursor();
  const throwOnTimeout = options.throwOnTimeout !== false;

  const check = (): (ControlSubscriptionBatch<T> & { timedOut: boolean }) | undefined => {
    const batch = buffer.read({ after, limit: options.limit });
    if (batch.events.length === 0) return undefined;
    if (!options.predicate) return { ...batch, timedOut: false };
    const events = batch.events.filter(options.predicate);
    if (events.length === 0) return undefined;
    return {
      ...batch,
      events,
      cursor: events[events.length - 1].cursor,
      timedOut: false,
    };
  };

  const initial = check();
  if (initial) return initial;
  if (options.signal?.aborted) {
    throw controlError("CANCELLED", "wait was cancelled", { reason: "aborted" });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: () => void = () => undefined;
    const timerState: { timer?: ReturnType<typeof setTimeout> } = {};
    const cleanup = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timerState.timer !== undefined) clearTimeout(timerState.timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = () => {
      cleanup();
      reject(
        controlError("CANCELLED", "wait was cancelled", { reason: "aborted" })
      );
    };
    const onEvent = () => {
      const batch = check();
      if (batch) {
        cleanup();
        resolve(batch);
      }
    };
    const onTimeout = () => {
      cleanup();
      if (throwOnTimeout) {
        reject(
          controlError("TIMEOUT", "wait timed out", {
            timeoutMs,
            after,
          })
        );
        return;
      }
      const batch = buffer.read({ after, limit: options.limit });
      resolve({ ...batch, events: [], cursor: after, hasMore: false, timedOut: true });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = buffer.listen(onEvent);
    timerState.timer = setTimeout(onTimeout, timeoutMs);
    onEvent();
  });
}
