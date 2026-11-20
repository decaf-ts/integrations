import { Model } from "@decaf-ts/decorator-validation";
import { Constructor } from "@decaf-ts/decoration";
import { AdapterFlags, Condition, Context } from "@decaf-ts/core";

/**
 * @description TLS settings accepted by {@link RedisAdapter}
 * @summary `true` enables TLS with Node's default verification (server
 * certificate checked). An object enables TLS and forwards the standard Node
 * `tls.connect` options (`rejectUnauthorized`, `ca`, `cert`, `key`,
 * `servername`); set `rejectUnauthorized: false` only for a known development
 * server with a self-signed certificate.
 * @typedef {boolean | object} RedisTlsConfig
 * @memberOf module:redis
 */
export type RedisTlsConfig =
  | boolean
  | {
      rejectUnauthorized?: boolean;
      ca?: string | Buffer;
      cert?: string | Buffer;
      key?: string | Buffer;
      servername?: string;
      [key: string]: unknown;
    };

/**
 * @description Connection configuration accepted by {@link RedisAdapter}
 * @summary Supports both a full connection URL and the individual host/port/
 * credential fields. When `url` is provided it takes precedence over the
 * discrete fields. Set `tls` (or use a `rediss://` URL) to encrypt the
 * connection.
 *
 * Note on `KEYS`: Redis `KEYS` walks the whole keyspace and blocks the server
 * while it runs. Prefer `SCAN`/`scanIterator` (or a maintained index) in
 * production; the adapter's key listing is intended for small namespaces.
 * @typedef {object} RedisConfig
 * @property {string} [url] Full redis:// (or rediss://) connection string
 * @property {string} [host] Server host (defaults to localhost)
 * @property {number} [port] Server port (defaults to 6379)
 * @property {string} [username] ACL username
 * @property {string} [password] ACL password
 * @property {number} [database] Logical database index
 * @property {string} [prefix] Key namespace (defaults to decaf:redis)
 * @property {string} [user] Identity reported on created/updated records
 * @property {RedisTlsConfig} [tls] Enable TLS and optionally supply verification options
 * @memberOf module:redis
 */
export type RedisConfig = {
  url?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: number;
  prefix?: string;
  user?: string;
  tls?: RedisTlsConfig;
  /** Disable secondary-index query planning (writes still maintain existing indexes). */
  useSecondaryIndexes?: boolean;
};

/**
 * @description Adapter flags enriched with the acting user identity
 * @summary Extends the base adapter flags with the `UUID` field used by the
 * `createdBy`/`updatedBy` decorators.
 * @interface RedisFlags
 * @extends AdapterFlags
 * @property {string} UUID Identity of the user performing the operation
 * @memberOf module:redis
 */
export interface RedisFlags extends AdapterFlags {
  UUID: string;
}

/**
 * @description Contextual type used by the Redis adapter
 * @typedef {Context<RedisFlags>} RedisContext
 * @memberOf module:redis
 */
export type RedisContext = Context<RedisFlags>;

/**
 * @description Raw query descriptor executed by the Redis adapter
 * @summary Retains a structured condition for index planning alongside the
 * RAM-compatible predicate/sort/aggregation functions. The original predicate
 * checks every indexed candidate; opaque predicates use the scan fallback.
 * @typedef {object} RawRedisQuery
 * @template M
 * @memberOf module:redis
 */
export type RawRedisQuery<M extends Model = any> = {
  select: undefined | (keyof M)[];
  from: Constructor<M>;
  where: (el: M) => boolean;
  /** Original condition retained for index planning; the predicate remains authoritative. */
  condition?: Condition<M>;
  /** Set by the statement builder only when there is no WHERE clause. */
  unfiltered?: boolean;
  sort?: (el: M, el2: M) => number;
  groupBy?: (keyof M)[];
  limit?: number;
  skip?: number;
  count?: keyof M | null;
  countDistinct?: keyof M;
  min?: keyof M;
  max?: keyof M;
  sum?: keyof M;
  avg?: keyof M;
  distinct?: keyof M;
};
