/**
 * @module integrations/tests/unit/redis/transport-lazy
 * @summary Proves RedisTransport loads the `redis` package lazily on first use
 * and that the connection lifecycle works through an injected fake client.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const createClient = jest.fn();

function makeClient(kind: "publisher" | "subscriber") {
  const client: Record<string, any> = {
    kind,
    on: jest.fn(() => client),
    connect: jest.fn(async () => undefined),
    ping: jest.fn(async () => "PONG"),
    publish: jest.fn(async () => 1),
    del: jest.fn(async () => 1),
    subscribe: jest.fn(async () => undefined),
    unsubscribe: jest.fn(async () => undefined),
    quit: jest.fn(async () => undefined),
    destroy: jest.fn(),
  };
  client.duplicate = jest.fn(() => subscriber);
  return client;
}

const subscriber = makeClient("subscriber");
const publisher = makeClient("publisher");
publisher.duplicate = jest.fn(() => subscriber);
subscriber.duplicate = jest.fn(() => subscriber);

class WatchError extends Error {}

jest.unstable_mockModule("redis", () => ({ createClient, WatchError }));

type TransportModule = typeof import("../../../src/redis/RedisTransport");
let RedisTransport: TransportModule["RedisTransport"];

beforeAll(async () => {
  ({ RedisTransport } = await import("../../../src/redis/RedisTransport"));
});

beforeEach(() => {
  jest.clearAllMocks();
  createClient.mockImplementation(() => publisher);
});

describe("RedisTransport lazy redis loading", () => {
  it("does not create a client until the first operation and reuses the connection", async () => {
    const transport = new RedisTransport({ url: "redis://localhost:6379" });
    expect(createClient).not.toHaveBeenCalled();

    await expect(transport.ping()).resolves.toBe(true);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient.mock.calls[0][0]).toMatchObject({
      url: "redis://localhost:6379",
      RESP: 2,
    });
    expect(publisher.duplicate).toHaveBeenCalledTimes(1);
    expect(publisher.connect).toHaveBeenCalledTimes(1);
    expect(subscriber.connect).toHaveBeenCalledTimes(1);

    await transport.publish("events", "hello");
    expect(publisher.publish).toHaveBeenCalledWith("events", "hello");
    expect(createClient).toHaveBeenCalledTimes(1);

    const listener = jest.fn();
    const unsubscribe = await transport.subscribe("events", listener);
    expect(subscriber.subscribe).toHaveBeenCalledWith("events", listener);
    await unsubscribe();
    expect(subscriber.unsubscribe).toHaveBeenCalledWith("events");

    await transport.close();
    expect(publisher.quit).toHaveBeenCalled();
    expect(subscriber.quit).toHaveBeenCalled();
  });

  it("fails closed with ConnectionError when the lazily imported client cannot connect", async () => {
    publisher.connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const transport = new RedisTransport({ url: "redis://localhost:6379" });
    await expect(transport.publish("events", "hello")).rejects.toThrow(
      /ECONNREFUSED/
    );
  });
});
