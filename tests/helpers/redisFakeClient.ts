import { jest } from "@jest/globals";
import { createHash } from "node:crypto";

export type FakeRedisClient = ReturnType<typeof createFakeRedisClient>;

/**
 * Minimal in-memory stand-in for a node-redis client, covering exactly the
 * surface the Redis adapter uses. Keeps a per-key hash so CRUD and raw queries
 * can be exercised without a live server.
 */
export function createFakeRedisClient() {
  const hashes = new Map<string, Map<string, string>>();
  const scripts = new Map<string, string>();

  const hashOf = (key: string) => {
    let hash = hashes.get(key);
    if (!hash) {
      hash = new Map();
      hashes.set(key, hash);
    }
    return hash;
  };

  const client = {
    hashes,
    isOpen: true,
    hSetNX: jest.fn(
      async (key: string, field: string, value: string): Promise<number> => {
        const hash = hashOf(key);
        if (hash.has(field)) return 0;
        hash.set(field, value);
        return 1;
      }
    ),
    hGet: jest.fn(
      async (key: string, field: string): Promise<string | null> => {
        const hash = hashes.get(key);
        return hash && hash.has(field) ? (hash.get(field) as string) : null;
      }
    ),
    hExists: jest.fn(
      async (key: string, field: string): Promise<boolean> =>
        hashes.get(key)?.has(field) ?? false
    ),
    hSet: jest.fn(
      async (key: string, field: string, value: string): Promise<number> => {
        hashOf(key).set(field, value);
        return 1;
      }
    ),
    hDel: jest.fn(async (key: string, field: string): Promise<number> =>
      hashes.get(key)?.delete(field) ? 1 : 0
    ),
    hGetAll: jest.fn(async (key: string): Promise<Record<string, string>> =>
      Object.fromEntries(hashes.get(key) ?? [])
    ),
    hLen: jest.fn(async (key: string) => hashes.get(key)?.size ?? 0),
    // Unit-model CRUD has no secondary indexes. Index scripts and concurrency
    // are exercised against a real Redis server by redis-indexes.test.ts.
    eval: jest.fn(
      async (
        script: string,
        options: { keys: string[]; arguments: string[] }
      ): Promise<unknown> => {
        scripts.set(createHash("sha1").update(script).digest("hex"), script);
        if (script.startsWith("-- decaf-indexed-read-v1")) {
          const plan = JSON.parse(options.arguments[0]);
          if (plan.op !== "ids")
            throw new Error("Secondary indexes require live Redis tests");
          return plan.ids.flatMap((id: string) => {
            const value = hashes.get(options.keys[0])?.get(id);
            return value === undefined ? [] : [[id, value]];
          });
        }
        const [operation, id, raw] = options.arguments;
        const key = options.keys[0];
        const old = await client.hGet(key, id);
        if (operation === "create")
          return [await client.hSetNX(key, id, raw), old];
        if (old === null) return [0];
        if (operation === "delete") await client.hDel(key, id);
        else await client.hSet(key, id, raw);
        return [1, old];
      }
    ),
    evalSha: jest.fn(
      async (
        hash: string,
        options: { keys: string[]; arguments: string[] }
      ): Promise<unknown> => {
        const script = scripts.get(hash);
        if (!script) throw new Error("NOSCRIPT No matching script");
        return client.eval(script, options);
      }
    ),
    publish: jest.fn(async (): Promise<number> => 1),
    duplicate: jest.fn((): FakeRedisClient => createFakeRedisClient()),
    connect: jest.fn(async (): Promise<void> => undefined),
    quit: jest.fn(async (): Promise<void> => undefined),
    disconnect: jest.fn(async (): Promise<void> => undefined),
    subscribe: jest.fn(async (): Promise<void> => undefined),
    unsubscribe: jest.fn(async (): Promise<void> => undefined),
  };
  return client;
}
