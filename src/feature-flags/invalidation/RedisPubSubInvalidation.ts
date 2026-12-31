/**
 * @module integrations/feature-flags/invalidation/RedisPubSubInvalidation
 * @summary Optional Redis pub/sub invalidation adapter for multi-instance feature-flag refresh.
 */
import type {
  FeatureFlagInvalidationAdapter,
  FeatureFlagInvalidationEvent,
  FeatureFlagInvalidationListener,
  FeatureFlagInvalidationUnsubscribe,
} from "./types";

/** Default Redis pub/sub channel used to broadcast invalidations. */
export const FEATURE_FLAG_INVALIDATION_CHANNEL =
  "decaf:feature-flags:invalidation";

const REDIS_SPECIFIER = "redis";

/**
 * Minimal structural surface of the optional `redis` peer used for pub/sub.
 * The peer is loaded dynamically only when no client/factory is injected, so
 * import of the feature-flags module never requires `redis`.
 */
export interface RedisPubSubClientLike {
  /** Whether the client connection is already open. */
  isOpen?: boolean;
  /** Opens the client connection. */
  connect?(): Promise<unknown> | unknown;
  /** Gracefully closes the client connection. */
  quit?(): Promise<unknown> | unknown;
  /** Forcefully disconnects the client. */
  disconnect?(): void | Promise<unknown>;
  /** Subscribes to a channel with a message handler. */
  subscribe?(
    channel: string,
    listener: (message: string, channel?: string) => void
  ): Promise<unknown> | unknown;
  /** Unsubscribes from a channel (or all channels). */
  unsubscribe?(channel?: string): Promise<unknown> | unknown;
  /** Publishes a message to a channel and returns the receiver count. */
  publish?(channel: string, message: string): Promise<number> | number;
  /** Registers an event listener such as `error` or `ready`. */
  on?(event: string, listener: (...args: any[]) => void): unknown;
}

/** Factory producing a Redis client, synchronously or asynchronously. */
export type RedisPubSubClientFactory = () =>
  | RedisPubSubClientLike
  | Promise<RedisPubSubClientLike>;

/** Options for the Redis pub/sub invalidation adapter. */
export interface RedisPubSubInvalidationOptions {
  /** Channel to subscribe to and publish on. */
  channel?: string;
  /** Redis connection URL used when the peer creates its own client. */
  url?: string;
  /** Unique id of this instance, used to suppress self-echo messages. */
  instanceId?: string;
  /** Origin label placed on published messages. */
  origin?: string;
  /** Provider label associated with invalidations. */
  provider?: string;
  /** Pre-configured subscriber client to reuse instead of creating one. */
  subscriber?: RedisPubSubClientLike;
  /** Pre-configured publisher client to reuse instead of creating one. */
  publisher?: RedisPubSubClientLike;
  /** Custom client factory used instead of dynamically importing `redis`. */
  clientFactory?: RedisPubSubClientFactory;
  /** Listener invoked when a remote invalidation is received. */
  onInvalidate?: FeatureFlagInvalidationListener;
  /** Listener invoked when start/publish fails. */
  onError?: (error: unknown) => void;
}

function defaultInstanceId(): string {
  const cryptoApi = (
    globalThis as {
      crypto?: { randomUUID?: () => string };
    }
  ).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

/**
 * Optional Redis pub/sub invalidation adapter.
 *
 * Uses the existing optional `redis` peer via a lazy dynamic import (or an
 * injected client/factory) and publishes only notification payloads, never
 * flag values. Messages from the same `instanceId` are ignored to avoid
 * refresh echo loops.
 */
export class RedisPubSubInvalidation
  implements FeatureFlagInvalidationAdapter
{
  /** Adapter name reported in invalidation events. */
  readonly name = "redis-pubsub";
  /** Redis channel used for invalidation notifications. */
  readonly channel: string;
  /** Instance id used to suppress self-originated notifications. */
  readonly instanceId: string;
  private readonly options: RedisPubSubInvalidationOptions;
  private readonly listeners = new Set<FeatureFlagInvalidationListener>();
  private subscriberClient?: RedisPubSubClientLike;
  private publisherClient?: RedisPubSubClientLike;
  private ownedSubscriber = false;
  private ownedPublisher = false;
  private runningValue = false;
  private lastInvalidatedAt?: number;

  /**
   * Creates an invalidation adapter.
   *
   * @param options - Channel, client injection, and callback options.
   */
  constructor(options: RedisPubSubInvalidationOptions = {}) {
    this.options = options;
    this.channel = options.channel ?? FEATURE_FLAG_INVALIDATION_CHANNEL;
    this.instanceId = options.instanceId ?? defaultInstanceId();
  }

  /** Whether the adapter is subscribed and running. */
  get running(): boolean {
    return this.runningValue;
  }

  /** Epoch timestamp (ms) of the last received or published invalidation. */
  get lastInvalidationAt(): number | undefined {
    return this.lastInvalidatedAt;
  }

  /**
   * Subscribes to invalidation events received from Redis.
   *
   * @param listener - Listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: FeatureFlagInvalidationListener): FeatureFlagInvalidationUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async createClient(): Promise<RedisPubSubClientLike> {
    if (this.options.clientFactory) {
      return await this.options.clientFactory();
    }
    const redis = (await import(/* @vite-ignore */ REDIS_SPECIFIER)) as {
      createClient?: (options?: { url?: string }) =>
        | RedisPubSubClientLike
        | Promise<RedisPubSubClientLike>;
    };
    if (typeof redis.createClient !== "function") {
      throw new Error(
        "Optional redis peer does not expose createClient; configure a clientFactory"
      );
    }
    return await redis.createClient(
      this.options.url ? { url: this.options.url } : undefined
    );
  }

  private async ensureConnected(
    client: RedisPubSubClientLike
  ): Promise<void> {
    if (
      typeof client.connect === "function" &&
      client.isOpen !== true
    ) {
      await client.connect();
    }
  }

  private async acquire(
    kind: "subscriber" | "publisher"
  ): Promise<{ client: RedisPubSubClientLike; owned: boolean }> {
    const injected =
      kind === "subscriber"
        ? this.options.subscriber
        : this.options.publisher;
    if (injected) return { client: injected, owned: false };
    const client = await this.createClient();
    await this.ensureConnected(client);
    return { client, owned: true };
  }

  private emit(event: FeatureFlagInvalidationEvent): void {
    this.lastInvalidatedAt = event.at;
    try {
      this.options.onInvalidate?.(event);
    } catch {
      // Observability handlers must never break invalidation delivery.
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break invalidation delivery.
      }
    }
  }

  private handleMessage(message: unknown): void {
    let payload: unknown;
    try {
      payload = JSON.parse(String(message));
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return;
    }
    const record = payload as Record<string, unknown>;
    if (
      record.origin === this.instanceId ||
      (this.options.origin !== undefined &&
        record.origin === this.options.origin)
    ) {
      return;
    }
    const keys = Array.isArray(record.keys)
      ? record.keys.filter((key): key is string => typeof key === "string")
      : undefined;
    this.emit({
      source:
        typeof record.source === "string" ? record.source : this.name,
      reason:
        typeof record.reason === "string" ? record.reason : "invalidation",
      at:
        typeof record.at === "number" && Number.isFinite(record.at)
          ? record.at
          : Date.now(),
      keys,
      origin:
        typeof record.origin === "string" ? record.origin : undefined,
    });
  }

  /**
   * Acquires the clients and subscribes to the invalidation channel. Throws
   * and releases clients when the subscriber cannot be established.
   */
  async start(): Promise<void> {
    if (this.runningValue) return;
    this.runningValue = true;
    try {
      const subscriber = await this.acquire("subscriber");
      this.subscriberClient = subscriber.client;
      this.ownedSubscriber = subscriber.owned;
      if (typeof subscriber.client.subscribe !== "function") {
        throw new Error(
          "Redis invalidation subscriber does not support subscribe()"
        );
      }
      await subscriber.client.subscribe(this.channel, (message) =>
        this.handleMessage(message)
      );
      if (!this.publisherClient) {
        const publisher = await this.acquire("publisher");
        this.publisherClient = publisher.client;
        this.ownedPublisher = publisher.owned;
      }
    } catch (error) {
      this.runningValue = false;
      await this.releaseClients();
      this.options.onError?.(error);
      throw error;
    }
  }

  /**
   * Publishes an invalidation notification (never flag values) to the channel.
   *
   * @param keys - Optional flag keys to invalidate; all keys when omitted.
   */
  async publish(keys?: string[]): Promise<void> {
    try {
      if (!this.publisherClient) {
        const publisher = await this.acquire("publisher");
        this.publisherClient = publisher.client;
        this.ownedPublisher = publisher.owned;
      }
      if (typeof this.publisherClient.publish !== "function") {
        throw new Error(
          "Redis invalidation publisher does not support publish()"
        );
      }
      const payload = {
        type: "invalidation",
        source: this.name,
        reason: "invalidation",
        origin: this.options.origin ?? this.instanceId,
        keys: keys && keys.length > 0 ? [...keys] : undefined,
        at: Date.now(),
      };
      await this.publisherClient.publish(
        this.channel,
        JSON.stringify(payload)
      );
    } catch (error) {
      this.options.onError?.(error);
      throw error;
    }
  }

  private async closeClient(client: RedisPubSubClientLike): Promise<void> {
    try {
      if (typeof client.quit === "function") {
        await client.quit();
      } else if (typeof client.disconnect === "function") {
        await client.disconnect();
      }
    } catch {
      // Best-effort teardown.
    }
  }

  private async releaseClients(forceOwned = false): Promise<void> {
    const subscriber = this.subscriberClient;
    const publisher = this.publisherClient;
    const ownedSubscriber = this.ownedSubscriber;
    const ownedPublisher = this.ownedPublisher;
    this.subscriberClient = undefined;
    this.publisherClient = undefined;
    this.ownedSubscriber = false;
    this.ownedPublisher = false;
    if (subscriber) {
      try {
        if (typeof subscriber.unsubscribe === "function") {
          await subscriber.unsubscribe(this.channel);
        }
      } catch {
        // Best-effort teardown.
      }
      if (ownedSubscriber || forceOwned) await this.closeClient(subscriber);
    }
    if (publisher && publisher !== subscriber) {
      if (ownedPublisher || forceOwned) await this.closeClient(publisher);
    }
  }

  /** Unsubscribes, stops the adapter, and closes clients it created itself. */
  async stop(): Promise<void> {
    this.runningValue = false;
    await this.releaseClients();
  }
}
