import { Condition, GroupOperator, Operator } from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import type { Constructor } from "@decaf-ts/decoration";
import type { RedisClientType } from "redis";
import { createHash } from "node:crypto";
import { ConflictError } from "@decaf-ts/db-decorators";
import type { RedisAdapter } from "./adapter";
import { deserialize } from "./serialization";

type IndexValue = { member: string; score?: number };
type IndexValues = Record<string, IndexValue>;
type IndexPlan =
  | { op: "ids"; ids: string[] }
  | { op: "eq"; field: string; values: IndexValue[] }
  | { op: "range"; field: string; min: string; max: string }
  | { op: "and" | "or"; left: IndexPlan; right: IndexPlan };

const encode = (value: string) => Buffer.from(value).toString("hex");
const separator = "\0";
const scriptHashes = new Map<string, string>();

/** Use Redis's script cache, recovering transparently after SCRIPT FLUSH/restart. */
export async function executeRedisScript(
  client: Pick<RedisClientType, "eval" | "evalSha">,
  script: string,
  keys: string[],
  args: string[]
): Promise<unknown> {
  let hash = scriptHashes.get(script);
  if (!hash) {
    hash = createHash("sha1").update(script).digest("hex");
    scriptHashes.set(script, hash);
  }
  const options = { keys, arguments: args };
  try {
    return await client.evalSha(hash, options);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("NOSCRIPT"))
      throw error;
    return client.eval(script, options);
  }
}

function indexValue(value: unknown, id: string): IndexValue {
  if (typeof value === "number" && Number.isFinite(value))
    return { member: id, score: value };
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return { member: id, score: value.getTime() };
  const token =
    value == null
      ? "u"
      : typeof value === "string"
        ? `s${encode(value)}`
        : typeof value === "boolean"
          ? `b${Number(value)}`
          : typeof value === "bigint"
            ? `i${value}`
            : "o";
  return { member: `${token}${separator}${id}` };
}

/** Precompute tokens in JavaScript so Dates and bigints retain their exact representation. */
export function redisIndexValues(
  record: Record<string, unknown>,
  id: string
): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(record).map(([field, value]) => [
        encode(field),
        indexValue(value, id),
      ])
    )
  );
}

/**
 * @description Builds the Redis key used for a model index.
 * @summary Builds the Redis key used for a model index.
 * @param {any} tableKey - The tableKey input.
 * @returns {any} The resulting value.
 */
export function redisIndexKey(tableKey: string): string {
  return `${tableKey}:__indexes_v1`;
}

function scriptKeys(table: string, signature: string): string[] {
  const key = redisIndexKey(table);
  return [
    table,
    key,
    ...(JSON.parse(signature) as string[]).flatMap((field) => [
      `${key}:${field}:n`,
      `${key}:${field}:v`,
    ]),
  ];
}

/**
 * @description Builds Redis write options from persistence metadata.
 * @summary Builds Redis write options from persistence metadata.
 * @param {any} table - The table input.
 * @param {any} operation - The operation input.
 * @param {any} id - The id input.
 * @param {any} raw - The raw input.
 * @param {any} values - The values input.
 * @param {any} signature - The signature input.
 * @returns {any} The resulting value.
 */
export function redisWriteOptions(
  table: string,
  operation: string,
  id: string,
  raw: string,
  values: string,
  signature: string
) {
  return {
    keys: scriptKeys(table, signature),
    arguments: [operation, id, raw, values, signature],
  };
}

/** Shared by single-record writes and transaction EXEC. All changes are one Redis operation. */
export const redisWriteScript = `-- decaf-indexed-write-v1
local signature = redis.call('HGET', KEYS[2], 'fields') or '[]'
if signature ~= ARGV[5] then return {-1} end
local exists = redis.call('HEXISTS', KEYS[1], ARGV[2])
if ARGV[1] == 'create' and exists == 1 then return {0} end
if (ARGV[1] == 'update' or ARGV[1] == 'delete') and exists == 0 then return {0} end
local old = ARGV[1] == 'delete' and redis.call('HGET', KEYS[1], ARGV[2]) or false
local fields = cjson.decode(signature)
local previous = cjson.decode(redis.call('HGET', KEYS[2], 'row:' .. ARGV[2]) or '{}')
local values = cjson.decode(ARGV[4])
local current = {}
for i, field in ipairs(fields) do
  local before = previous[field]
  if before then
    local key = before.score ~= nil and KEYS[2 * i + 1] or KEYS[2 * i + 2]
    redis.call('ZREM', key, before.member)
  end
  if ARGV[1] ~= 'delete' then
    local after = values[field] or {member = 'u' .. string.char(0) .. ARGV[2]}
    local key = after.score ~= nil and KEYS[2 * i + 1] or KEYS[2 * i + 2]
    local score = after.score ~= nil and string.format('%.17g', after.score) or '0'
    redis.call('ZADD', key, score, after.member)
    current[field] = after
  end
end
if ARGV[1] == 'delete' then
  redis.call('HDEL', KEYS[1], ARGV[2])
  redis.call('HDEL', KEYS[2], 'row:' .. ARGV[2])
else
  redis.call('HSET', KEYS[1], ARGV[2], ARGV[3])
  if #fields > 0 then redis.call('HSET', KEYS[2], 'row:' .. ARGV[2], cjson.encode(current)) end
end
return {1, old or false}
`;

// Fetch candidates and their records atomically: a concurrent update cannot move
// a record into an index between choosing IDs and reading the corresponding hash.
/**
 * @description Lua script used to execute Redis reads safely.
 * @summary Lua script used to execute Redis reads safely.
 */
export const redisReadScript = `-- decaf-indexed-read-v1
local plan = cjson.decode(ARGV[1])
local signature = redis.call('HGET', KEYS[2], 'fields') or '[]'
if plan.op ~= 'ids' and signature ~= ARGV[2] then return false end
local fields = cjson.decode(signature)
local available = {}
for i, field in ipairs(fields) do available[field] = i end
local function candidates(plan)
  if plan.op == 'ids' then return plan.ids end
  if plan.op == 'and' or plan.op == 'or' then
    local left, right = candidates(plan.left), candidates(plan.right)
    if not left or not right then return nil end
    local seen, out = {}, {}
    for _, id in ipairs(left) do seen[id] = true end
    if plan.op == 'and' then
      for _, id in ipairs(right) do if seen[id] then table.insert(out, id); seen[id] = nil end end
    else
      for _, id in ipairs(right) do seen[id] = true end
      for id, _ in pairs(seen) do table.insert(out, id) end
    end
    return out
  end
  local i = available[plan.field]
  if not i then return nil end
  local numeric, lexicographic = KEYS[2 * i + 1], KEYS[2 * i + 2]
  local seen, out = {}, {}
  local function append(ids, lex)
    for _, member in ipairs(ids) do
      local id = lex and string.sub(member, string.find(member, string.char(0), 1, true) + 1) or member
      if not seen[id] then seen[id] = true; table.insert(out, id) end
    end
  end
  if plan.op == 'eq' then
    for _, value in ipairs(plan.values) do
      if value.score ~= nil then
        local score = string.format('%.17g', value.score)
        append(redis.call('ZRANGEBYSCORE', numeric, score, score), false)
      else
        local prefix = value.member
        append(redis.call('ZRANGEBYLEX', lexicographic, '[' .. prefix, '[' .. prefix .. string.char(255)), true)
      end
    end
  else
    append(redis.call('ZRANGEBYSCORE', numeric, plan.min, plan.max), false)
    -- JS comparisons coerce strings, booleans and bigints. Include these and let
    -- the original predicate decide, rather than losing valid mixed-type rows.
    append(redis.call('ZRANGE', lexicographic, 0, -1), true)
  end
  return out
end
local ids = candidates(plan)
if not ids then return false end
local out = {}
for _, id in ipairs(ids) do
  local value = redis.call('HGET', KEYS[1], id)
  if value then table.insert(out, {id, value}) end
end
return out
`;

/** Internal query planner and lazy, WATCH-protected secondary-index backfill. */
export class RedisIndexes {
  private builds = new Map<string, Promise<boolean>>();
  private signatures = new Map<string, string>();

  constructor(private readonly adapter: RedisAdapter) {}

  async write(
    table: string,
    operation: string,
    id: string,
    raw: string,
    values: string
  ): Promise<[number, string?]> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const options = redisWriteOptions(
        table,
        operation,
        id,
        raw,
        values,
        this.signatures.get(table) ?? "[]"
      );
      const result = (await executeRedisScript(
        this.adapter.client,
        redisWriteScript,
        options.keys,
        options.arguments
      )) as [number, string?];
      if (result[0] !== -1) return result;
      // The manifest changed (e.g. another process just backfilled indexes).
      // Retry with every index key explicitly declared, as Dragonfly requires.
      this.signatures.set(
        table,
        (await this.adapter.client.hGet(redisIndexKey(table), "fields")) ?? "[]"
      );
    }
    throw new ConflictError(
      "Redis index definitions changed during the write; retry the operation"
    );
  }

  async rebuild(clazz: Constructor<Model>): Promise<boolean> {
    const fields = this.fields(clazz);
    if (!fields.length) return true;
    return this.build(this.adapter.recordKey(Model.tableName(clazz)), fields);
  }

  private fields(clazz: Constructor<Model>): string[] {
    const fields = new Set<string>();
    for (const [attribute, variants] of Object.entries(Model.indexes(clazz))) {
      fields.add(Model.columnName(clazz, attribute as keyof Model));
      for (const variant of Object.values(variants))
        for (const component of variant.compositions ?? [])
          fields.add(Model.columnName(clazz, component as keyof Model));
    }
    return [...fields].map(encode).sort();
  }

  private plan(
    clazz: Constructor<Model>,
    condition: Condition<Model>,
    fields: Set<string>
  ): IndexPlan | undefined {
    const { attr1, operator, comparison } = condition as unknown as {
      attr1: string | Condition<Model>;
      operator: Operator | GroupOperator;
      comparison: any;
    };
    if (operator === GroupOperator.AND || operator === GroupOperator.OR) {
      const left = this.plan(clazz, attr1 as Condition<Model>, fields);
      const right = this.plan(clazz, comparison, fields);
      if (left && right)
        return {
          op: operator === GroupOperator.AND ? "and" : "or",
          left,
          right,
        };
      return operator === GroupOperator.AND ? (left ?? right) : undefined;
    }
    if (typeof attr1 !== "string") return undefined;
    const values = operator === Operator.IN ? comparison : [comparison];
    if (
      (operator === Operator.EQUAL || operator === Operator.IN) &&
      Array.isArray(values)
    ) {
      if (
        values.some(
          (v) =>
            (v !== null && typeof v === "object") ||
            typeof v === "function" ||
            typeof v === "symbol"
        )
      )
        return undefined;
      if (attr1 === Model.pk(clazz)) {
        if (
          values.some((v) => !["string", "number", "bigint"].includes(typeof v))
        )
          return undefined;
        return { op: "ids", ids: [...new Set<string>(values.map(String))] };
      }
      const field = encode(Model.columnName(clazz, attr1 as keyof Model));
      if (!fields.has(field)) return undefined;
      return { op: "eq", field, values: values.map((v) => indexValue(v, "")) };
    }
    const field = encode(Model.columnName(clazz, attr1 as keyof Model));
    if (!fields.has(field)) return undefined;
    const bound = (value: unknown): number | undefined =>
      value instanceof Date
        ? value.getTime()
        : typeof value === "number"
          ? value
          : undefined;
    const value = bound(comparison);
    if (value !== undefined && Number.isFinite(value)) {
      switch (operator) {
        case Operator.BIGGER:
          return { op: "range", field, min: `(${value}`, max: "+inf" };
        case Operator.BIGGER_EQ:
          return { op: "range", field, min: `${value}`, max: "+inf" };
        case Operator.SMALLER:
          return { op: "range", field, min: "-inf", max: `(${value}` };
        case Operator.SMALLER_EQ:
          return { op: "range", field, min: "-inf", max: `${value}` };
      }
    }
    if (
      operator === Operator.BETWEEN &&
      Array.isArray(comparison) &&
      comparison.length === 2
    ) {
      const min = bound(comparison[0]),
        max = bound(comparison[1]);
      if (
        min !== undefined &&
        max !== undefined &&
        Number.isFinite(min) &&
        Number.isFinite(max)
      )
        return { op: "range", field, min: `${min}`, max: `${max}` };
    }
    return undefined;
  }

  async load(
    clazz: Constructor<Model>,
    condition?: Condition<Model>
  ): Promise<[string, string][] | undefined> {
    if (!condition) return undefined;
    const fields = this.fields(clazz);
    const plan = this.plan(clazz, condition, new Set(fields));
    if (!plan) return undefined;
    const table = this.adapter.recordKey(Model.tableName(clazz));
    const signature =
      plan.op === "ids" ? "[]" : await this.ensure(table, fields);
    if (signature === undefined) return undefined;
    if (plan.op !== "ids") this.signatures.set(table, signature);
    const result = await executeRedisScript(
      this.adapter.client,
      redisReadScript,
      scriptKeys(table, signature),
      [JSON.stringify(plan), signature]
    );
    return result === null ? undefined : (result as [string, string][]);
  }

  private async ensure(
    table: string,
    requested: string[]
  ): Promise<string | undefined> {
    const key = redisIndexKey(table);
    const signature = (await this.adapter.client.hGet(key, "fields")) ?? "[]";
    const current = JSON.parse(signature) as string[];
    if (requested.every((field) => current.includes(field))) return signature;
    const pending = this.builds.get(table);
    if (pending) {
      if (!(await pending)) return undefined;
      return this.ensure(table, requested);
    }
    const build = this.build(table, [...new Set([...current, ...requested])]);
    this.builds.set(table, build);
    try {
      return (await build)
        ? ((await this.adapter.client.hGet(key, "fields")) ?? undefined)
        : undefined;
    } finally {
      this.builds.delete(table);
    }
  }

  private async build(table: string, fields: string[]): Promise<boolean> {
    const client = this.adapter.client.duplicate();
    try {
      await client.connect();
      const key = redisIndexKey(table);
      // No index is made visible until its complete backfill commits. Concurrent
      // writers/builders invalidate WATCH; the caller then uses the scan fallback.
      await client.watch([table, key]);
      const existing = JSON.parse(
        (await client.hGet(key, "fields")) ?? "[]"
      ) as string[];
      fields = [...new Set([...existing, ...fields])];
      const multi = client.multi();
      for (const field of fields)
        multi.del([`${key}:${field}:n`, `${key}:${field}:v`]);
      multi.del(key);
      for await (const batch of client.hScanIterator(table, { COUNT: 500 })) {
        for (const { field: id, value: raw } of batch) {
          const values = JSON.parse(
            redisIndexValues(deserialize(raw), id)
          ) as IndexValues;
          const stored: IndexValues = {};
          for (const field of fields) {
            const value = values[field] ?? indexValue(undefined, id);
            stored[field] = value;
            multi.zAdd(
              `${key}:${field}:${value.score === undefined ? "v" : "n"}`,
              {
                score: value.score ?? 0,
                value: value.member,
              }
            );
          }
          multi.hSet(key, `row:${id}`, JSON.stringify(stored));
        }
      }
      multi.hSet(key, "fields", JSON.stringify(fields));
      await multi.exec();
      return true;
    } catch (error) {
      const { WatchError } = await import("redis");
      if (error instanceof WatchError) return false;
      throw error;
    } finally {
      if (client.isOpen) await client.quit();
    }
  }
}
