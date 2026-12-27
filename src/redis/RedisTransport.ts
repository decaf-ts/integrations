import type { RedisClientType } from "redis";
import { ConnectionError } from "@decaf-ts/core";

/**
 * Options accepted by {@link RedisTransport}.
 */
export interface RedisTransportOptions {
  /** Redis/Dragonfly URL (`redis://host:port`). */
  url: string;
  /** Approximate cap on a stream's length (default 10 000). */
  maxStreamLength?: number;
}

/** One entry read from a Redis stream. */
export interface RedisStreamEntry {
  key: string;
  id: string;
  message: string;
}

/** Bound on a single connection attempt, so readiness probes cannot hang. */
const CONNECT_TIMEOUT_MS = 1_000;
/** Reconnect attempts before `connect()` gives up and rejects. */
const MAX_RECONNECT_ATTEMPTS = 3;
/**
 * Bound on how long `close()` waits for in-flight unsubscribes and `quit()`
 * before it force-destroys the socket, so shutdown cannot hang.
 */
const CLOSE_TIMEOUT_MS = 2_000;

/**
 * Resolves `true` when `promise` settles within `ms`, or `false` on timeout.
 * The timer is always cleared so it never keeps the event loop alive.
 */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(done, done);
  });
}

/**
 * Closes a connection, waiting a bounded time for `quit()` and falling back to
 * `destroy()` when it does not settle. node-redis can leave `quit()` pending
 * forever if an unsubscribe is still in flight on the same connection.
 */
async function quitOrDestroy(client?: RedisClientType): Promise<void> {
  if (!client) return;
  const closed = await settleWithin(
    (async () => {
      await client.quit();
    })(),
    CLOSE_TIMEOUT_MS
  );
  if (closed) return;
  try {
    client.destroy();
  } catch {
    // best effort: the socket may already be gone
  }
}

/**
 * Socket options shared by every connection. A bounded reconnect strategy makes
 * a syntactically valid but unreachable endpoint fail fast instead of leaving
 * `connect()` pending forever (which would hang `ping()`).
 */
function boundedSocketOptions(): {
  connectTimeout: number;
  reconnectStrategy: (retries: number) => number | Error;
} {
  return {
    connectTimeout: CONNECT_TIMEOUT_MS,
    reconnectStrategy: (retries: number) =>
      retries >= MAX_RECONNECT_ATTEMPTS
        ? new Error(`Redis connection failed after ${retries} reconnect attempts`)
        : Math.min(100 * 2 ** retries, 1_000),
  };
}

/**
 * Thin Redis pub/sub and stream transport owned by the integrations package.
 *
 * It exists so consumers (for example the as-graph run bus) do not open their
 * own raw `redis` client: one publisher plus one subscriber connection are
 * created lazily, and stream reads use a dedicated connection per subscription.
 * RESP2 is requested explicitly because Dragonfly's RESP3 stream replies are not
 * parsed by the node-redis stream transformer.
 */
export class RedisTransport {
  private publisher?: RedisClientType;
  private subscriber?: RedisClientType;
  private connecting?: Promise<void>;
  private readonly streamClosers = new Set<() => Promise<void>>();
  private readonly pendingUnsubscribes = new Set<Promise<unknown>>();

  constructor(private readonly options: RedisTransportOptions) {}

  private async connect(): Promise<void> {
    if (this.publisher && this.subscriber) return;
    this.connecting ??= (async () => {
      const { createClient } = await import("redis");
      const publisher = createClient({
        url: this.options.url,
        RESP: 2,
        socket: boundedSocketOptions(),
      }) as unknown as RedisClientType;
      const subscriber = publisher.duplicate() as RedisClientType;
      publisher.on("error", () => undefined);
      subscriber.on("error", () => undefined);
      await Promise.all([publisher.connect(), subscriber.connect()]);
      this.publisher = publisher;
      this.subscriber = subscriber;
    })();
    try {
      await this.connecting;
    } catch (e: unknown) {
      this.connecting = undefined;
      throw new ConnectionError(e as Error);
    }
  }

  /** Publishes one message on a pub/sub channel. */
  async publish(channel: string, message: string): Promise<void> {
    await this.connect();
    await this.publisher!.publish(channel, message);
  }

  /** Subscribes to a pub/sub channel; resolves to the unsubscribe function. */
  async subscribe(
    channel: string,
    listener: (message: string) => void
  ): Promise<() => Promise<void>> {
    await this.connect();
    const subscriber = this.subscriber!;
    await subscriber.subscribe(channel, listener);
    return async () => {
      const pending = subscriber.unsubscribe(channel).catch(() => undefined);
      this.pendingUnsubscribes.add(pending);
      try {
        await pending;
      } finally {
        this.pendingUnsubscribes.delete(pending);
      }
    };
  }

  /** Appends one message to a stream, trimming to the configured length. */
  async streamAppend(key: string, message: string): Promise<string> {
    await this.connect();
    const id = await this.publisher!.xAdd(
      key,
      "*",
      { data: message },
      {
        TRIM: {
          strategy: "MAXLEN",
          strategyModifier: "~",
          threshold: this.options.maxStreamLength ?? 10_000,
        },
      }
    );
    return String(id);
  }

  /**
   * Subscribes to a stream from its current tail (or an explicit id) and
   * delivers only messages appended after that point. A missed message is
   * recovered by the caller's own replay path; this keeps the live fan-out
   * fast.
   */
  async streamSubscribe(
    key: string,
    listener: (message: string, id: string) => void,
    from?: string
  ): Promise<() => Promise<void>> {
    await this.connect();
    const { createClient } = await import("redis");
    const reader = createClient({
      url: this.options.url,
      RESP: 2,
      socket: boundedSocketOptions(),
    }) as unknown as RedisClientType;
    reader.on("error", () => undefined);
    await reader.connect();
    let lastId = from ?? "0-0";
    if (!from) {
      const tail = (await reader.xRevRange(key, "+", "-", { COUNT: 1 })) ?? [];
      lastId = tail.length ? tail[0].id : "0-0";
    }
    let stopped = false;
    const loop = (async () => {
      while (!stopped) {
        try {
          const reply = await reader.xRead([{ key, id: lastId }], {
            BLOCK: 1000,
            COUNT: 256,
          });
          if (!reply) continue;
          for (const stream of reply) {
            for (const entry of stream.messages) {
              lastId = entry.id;
              const data = entry.message?.["data"];
              if (typeof data === "string") listener(data, entry.id);
            }
          }
        } catch {
          if (stopped) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    })();
    const close = async () => {
      if (stopped) return;
      stopped = true;
      this.streamClosers.delete(close);
      try {
        await reader.quit();
      } catch {
        // best effort: the socket may already be closed
      }
      await loop.catch(() => undefined);
    };
    this.streamClosers.add(close);
    return close;
  }

  /** Deletes a key (used to release a finished run's stream). */
  async delete(key: string): Promise<void> {
    await this.connect();
    await this.publisher!.del(key);
  }

  /** Liveness probe on the publisher connection. */
  async ping(): Promise<boolean> {
    try {
      await this.connect();
      return (await this.publisher!.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  /** Closes stream subscriptions and both shared connections. */
  async close(): Promise<void> {
    for (const close of [...this.streamClosers]) await close();
    const publisher = this.publisher;
    const subscriber = this.subscriber;
    this.publisher = undefined;
    this.subscriber = undefined;
    this.connecting = undefined;
    // A pub/sub unsubscribe still in flight when `quit()` runs leaves node-redis
    // `quit()` pending forever, so let the pending unsubscribes settle (bounded)
    // before closing the shared connections.
    if (this.pendingUnsubscribes.size) {
      await settleWithin(
        Promise.allSettled([...this.pendingUnsubscribes]),
        CLOSE_TIMEOUT_MS
      );
    }
    await Promise.all([quitOrDestroy(subscriber), quitOrDestroy(publisher)]);
  }
}
