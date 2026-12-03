import { deepStrictEqual } from "node:assert";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Session } from "node:inspector";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BaseModel,
  Condition,
  OrderDirection,
  Repository,
  column,
  index,
  pk,
  table,
} from "@decaf-ts/core";
import { OperationKeys } from "@decaf-ts/db-decorators";
import { Model, model, type ModelArg } from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import {
  RedisAdapter,
  RedisFlavour,
  deserialize,
  serialize,
  type RawRedisQuery,
} from "../../src/redis";
import { redisReadScript } from "../../src/redis/indexes";

Model.setBuilder(Model.fromModel);

@uses(RedisFlavour)
@table("native_bench_deliveries")
@model()
class NativeBenchDelivery extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;
  @column("event_id")
  @index()
  eventId!: string;
  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["status", "dueAt"])
  status!: string;
  @column()
  dueAt!: Date;
  @column()
  payload!: string;
  constructor(arg?: ModelArg<NativeBenchDelivery>) {
    super(arg);
  }
}

export interface RedisNativeBenchmarkOptions {
  url: string;
  size: number;
  iterations: number;
  warmup: number;
  matches: number;
  payloadBytes: number;
  round?: number;
  prefix?: string;
  operations?: string[];
  operationProfileDir?: string;
  operationCoverageDir?: string;
}

type Row = Pick<
  NativeBenchDelivery,
  "id" | "eventId" | "status" | "dueAt" | "payload" | "createdAt" | "updatedAt"
>;
type Variant = "native" | "adapter" | "repository";
type Result = Row | Row[] | number | { rows: Row[]; count: number };
type NativePlan = Record<string, unknown>;
type Workload = {
  name: string;
  expected: Result;
  run: Record<Variant, () => Promise<Result>>;
};

// All paths return the same domain fields and revived Dates. Prototype differences
// are intentional: native Redis returns plain data; repositories return Models.
function domainRecord(record: Record<string, any>): Row {
  return {
    id: record.id,
    eventId: record.event_id,
    status: record.status,
    dueAt: record.dueAt,
    payload: record.payload,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function canonical(result: Result): unknown {
  if (typeof result === "number") return result;
  if (Array.isArray(result)) return result.map(canonical);
  if ("rows" in result)
    return { count: result.count, rows: result.rows.map(canonical) };
  return {
    id: result.id,
    eventId: result.eventId,
    status: result.status,
    dueAt: result.dueAt,
    payload: result.payload,
    createdAt: result.createdAt,
    updatedAt: result.updatedAt,
  };
}

export async function runRedisNativeBenchmark(
  options: RedisNativeBenchmarkOptions
) {
  const operationNames = [
    "read",
    "count",
    "equality",
    "membership",
    "due",
    "pagination",
  ];
  if (
    options.operations &&
    (!options.operations.length ||
      options.operations.some((name) => !operationNames.includes(name)))
  )
    throw new Error(`operations must select from ${operationNames.join(", ")}`);
  if (options.operationProfileDir && options.operationCoverageDir)
    throw new Error(
      "Use separate runs for operation CPU profiling and coverage"
    );
  for (const [key, value] of Object.entries({
    size: options.size,
    iterations: options.iterations,
    matches: options.matches,
    payloadBytes: options.payloadBytes,
  })) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new Error(`${key} must be a positive integer`);
  }
  if (!Number.isSafeInteger(options.warmup) || options.warmup < 0)
    throw new Error("warmup must be a non-negative integer");
  const prefix = options.prefix ?? `{redis-native-${randomUUID()}}`;
  const adapter = new RedisAdapter({ url: options.url, prefix }, prefix);
  const timings = [];
  let inspector: Session | undefined;
  const post = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      inspector!.post(method, params, (error, result) =>
        error ? reject(error) : resolve(result)
      );
    });
  try {
    await adapter.initialize();
    const client = adapter.client;
    const repo = new Repository<NativeBenchDelivery, RedisAdapter>(
      adapter,
      NativeBenchDelivery,
      true
    );
    // Both Decaf paths reuse an explicit request context. Connection setup,
    // context construction and index backfill are outside the timed operations.
    const { ctx } = await adapter["logCtx"](
      [NativeBenchDelivery],
      OperationKeys.READ,
      true
    );
    const tableKey = adapter.recordKey("native_bench_deliveries");
    const indexKey = `${tableKey}:__indexes_v1`;
    const now = new Date(1_700_000_000_000);
    const records: Record<string, string> = {};
    const fixture: Row[] = [];
    for (let i = 0; i < options.size; i++) {
      const record = {
        id: `d-${i}`,
        event_id: `event-${Math.floor(i / options.matches)}`,
        status: i % 100 === 0 ? "pending" : "completed",
        dueAt: new Date(now.getTime() + i * 1000),
        payload: "x".repeat(options.payloadBytes),
        createdAt: now,
        updatedAt: now,
      };
      records[record.id] = serialize(record);
      fixture.push(domainRecord(record));
    }
    await client.hSet(tableKey, records);
    await adapter.rebuildIndexes(NativeBenchDelivery);
    const readSha = await client.scriptLoad(redisReadScript);
    const hex = (value: string) => Buffer.from(value).toString("hex");
    const equalityPlan = (field: string, values: string[]): NativePlan => ({
      op: "eq",
      field: hex(field),
      values: values.map((value) => ({ member: `s${hex(value)}\0` })),
    });
    const byDueAt = (a: Row, b: Row) => a.dueAt.getTime() - b.dueAt.getTime();
    const attr = Condition.attribute<NativeBenchDelivery>;
    const equality = attr("eventId").eq("event-0");
    const membership = attr("eventId").in(["event-0", "event-1", "event-2"]);
    const cutoff = new Date(now.getTime() + options.size * 500);
    const due = attr("status").eq("pending").and(attr("dueAt").lte(cutoff));
    const makeQuery = (
      condition: Condition<NativeBenchDelivery>,
      where: (row: NativeBenchDelivery) => boolean
    ): RawRedisQuery<NativeBenchDelivery> => ({
      from: NativeBenchDelivery,
      select: undefined,
      condition,
      where,
      sort: byDueAt,
    });
    const equalityQuery = makeQuery(
      equality,
      (row) => row.eventId === "event-0"
    );
    const membershipQuery = makeQuery(membership, (row) =>
      ["event-0", "event-1", "event-2"].includes(row.eventId)
    );
    const dueQuery = makeQuery(
      due,
      (row) => row.status === "pending" && row.dueAt <= cutoff
    );

    // Deliberately match the adapter's HGET(manifest) + EVALSHA schedule and its
    // atomic snapshot semantics. Share only the codec and Lua, not its planner,
    // Model construction, logging, context handling or repository wrappers.
    const nativeQuery = async (
      plan: NativePlan,
      where: (row: NativeBenchDelivery) => boolean
    ): Promise<Row[]> => {
      const signature = await client.hGet(indexKey, "fields");
      if (signature === null) throw new Error("Benchmark indexes disappeared");
      const fields = JSON.parse(signature) as string[];
      const keys = [
        tableKey,
        indexKey,
        ...fields.flatMap((field) => [
          `${indexKey}:${field}:n`,
          `${indexKey}:${field}:v`,
        ]),
      ];
      const pairs = (await client.evalSha(readSha, {
        keys,
        arguments: [JSON.stringify(plan), signature],
      })) as [string, string][] | null;
      if (pairs === null)
        throw new Error("Benchmark index definitions changed");
      return pairs
        .map(([, raw]) => domainRecord(deserialize(raw)))
        .filter((row) => where(row as NativeBenchDelivery))
        .sort(byDueAt);
    };
    const eventPlan = equalityPlan("event_id", ["event-0"]);
    const memberPlan = equalityPlan("event_id", [
      "event-0",
      "event-1",
      "event-2",
    ]);
    const duePlan: NativePlan = {
      op: "and",
      left: equalityPlan("status", ["pending"]),
      right: {
        op: "range",
        field: hex("dueAt"),
        min: "-inf",
        max: String(cutoff.getTime()),
      },
    };
    const expectedEquality = fixture.filter((row) => row.eventId === "event-0");
    const workloads: Workload[] = [
      {
        name: "read",
        expected: fixture[0],
        run: {
          native: async () => {
            const raw = await client.hGet(tableKey, "d-0");
            if (raw === null) throw new Error("Benchmark record disappeared");
            return domainRecord(deserialize(raw));
          },
          adapter: async () =>
            domainRecord(await adapter.read(NativeBenchDelivery, "d-0", ctx)),
          repository: () => repo.read("d-0", ctx),
        },
      },
      {
        name: "count",
        expected: options.size,
        run: {
          native: () => client.hLen(tableKey),
          adapter: () =>
            adapter.raw<number, true>(
              {
                from: NativeBenchDelivery,
                select: undefined,
                where: () => true,
                unfiltered: true,
                count: null,
              },
              true,
              ctx
            ),
          repository: () => repo.count().execute(ctx),
        },
      },
      {
        name: "equality",
        expected: expectedEquality,
        run: {
          native: () => nativeQuery(eventPlan, equalityQuery.where),
          adapter: () => adapter.raw<Row[], true>(equalityQuery, true, ctx),
          repository: () =>
            repo
              .select()
              .where(equality)
              .orderBy("dueAt", OrderDirection.ASC)
              .execute(ctx),
        },
      },
      {
        name: "membership",
        expected: fixture.filter((row) =>
          ["event-0", "event-1", "event-2"].includes(row.eventId)
        ),
        run: {
          native: () => nativeQuery(memberPlan, membershipQuery.where),
          adapter: () => adapter.raw<Row[], true>(membershipQuery, true, ctx),
          repository: () =>
            repo
              .select()
              .where(membership)
              .orderBy("dueAt", OrderDirection.ASC)
              .execute(ctx),
        },
      },
      {
        name: "due",
        expected: fixture
          .filter((row) => row.status === "pending" && row.dueAt <= cutoff)
          .slice(0, 50),
        run: {
          native: async () =>
            (await nativeQuery(duePlan, dueQuery.where)).slice(0, 50),
          adapter: () =>
            adapter.raw<Row[], true>({ ...dueQuery, limit: 50 }, true, ctx),
          repository: () =>
            repo
              .select()
              .where(due)
              .orderBy("dueAt", OrderDirection.ASC)
              .limit(50)
              .execute(ctx),
        },
      },
      {
        name: "pagination",
        expected: {
          rows: expectedEquality.slice(0, 5),
          count: expectedEquality.length,
        },
        run: {
          native: async () => {
            const rows = await nativeQuery(eventPlan, equalityQuery.where);
            return { count: rows.length, rows: rows.slice(0, 5) };
          },
          adapter: async () => {
            const result = await adapter.raw<Row[], false>(
              { ...equalityQuery, limit: 5 },
              false,
              ctx
            );
            return { count: result.count!, rows: result.data };
          },
          repository: async () => {
            const page = await repo
              .select()
              .where(equality)
              .orderBy("dueAt", OrderDirection.ASC)
              .paginate(5, ctx);
            const rows = await page.page(1, ctx);
            return { rows, count: page.count! };
          },
        },
      },
    ];
    const variants: Variant[] = ["native", "adapter", "repository"];
    if (options.operationProfileDir || options.operationCoverageDir) {
      inspector = new Session();
      inspector.connect();
      await post("Profiler.enable");
      if (options.operationProfileDir) {
        mkdirSync(options.operationProfileDir, { recursive: true });
        await post("Profiler.setSamplingInterval", { interval: 100 });
      }
      if (options.operationCoverageDir)
        mkdirSync(options.operationCoverageDir, { recursive: true });
    }
    // Every sample represents a separate request. Core appends child contexts
    // when entering repository operations; retaining all prior requests makes
    // later samples pay for an ever-growing context tree. Reset outside timing.
    const beginRequest = () => ctx.cache.put("childContexts", []);
    for (let caseIndex = 0; caseIndex < workloads.length; caseIndex++) {
      const workload = workloads[caseIndex];
      if (options.operations && !options.operations.includes(workload.name))
        continue;
      const offset = ((options.round ?? 0) + caseIndex) % variants.length;
      for (const variant of [
        ...variants.slice(offset),
        ...variants.slice(0, offset),
      ]) {
        const operation = workload.run[variant];
        // Observe only the untimed correctness call, then restore the original
        // methods before warmup/timing. This proves the same command schedule
        // without adding instrumentation overhead to the samples.
        const redisCommands: string[] = [];
        const restore: (() => void)[] = [];
        const target = client as any;
        let verified: Result;
        try {
          for (const command of ["hGet", "hLen", "evalSha", "eval"]) {
            const descriptor = Object.getOwnPropertyDescriptor(client, command);
            const original = target[command];
            target[command] = function (...args: unknown[]) {
              redisCommands.push(command);
              return original.apply(this, args);
            };
            restore.push(() => {
              if (descriptor)
                Object.defineProperty(client, command, descriptor);
              else delete target[command];
            });
          }
          beginRequest();
          verified = await operation();
        } finally {
          for (const reset of restore) reset();
        }
        deepStrictEqual(
          canonical(verified),
          canonical(workload.expected),
          `${workload.name}/${variant}: result mismatch`
        );
        const expectedCommands =
          workload.name === "read"
            ? ["hGet"]
            : workload.name === "count"
              ? ["hLen"]
              : ["hGet", "evalSha"];
        deepStrictEqual(
          redisCommands,
          expectedCommands,
          `${workload.name}/${variant}: Redis commands differ`
        );
        for (let i = 0; i < options.warmup; i++) {
          beginRequest();
          await operation();
        }
        globalThis.gc?.();
        if (options.operationProfileDir) await post("Profiler.start");
        if (options.operationCoverageDir)
          await post("Profiler.startPreciseCoverage", {
            callCount: true,
            detailed: false,
          });
        const samplesMs: number[] = [];
        let last: Result = 0;
        const cpuStart = process.cpuUsage();
        for (let i = 0; i < options.iterations; i++) {
          beginRequest();
          const start = performance.now();
          last = await operation();
          samplesMs.push(performance.now() - start);
        }
        const cpuUsage = process.cpuUsage(cpuStart);
        const diagnosticName = `${options.size}-${options.round ?? 0}-${workload.name}-${variant}`;
        if (options.operationProfileDir) {
          const { profile } = await post("Profiler.stop");
          writeFileSync(
            join(options.operationProfileDir, `${diagnosticName}.cpuprofile`),
            JSON.stringify(profile)
          );
        }
        if (options.operationCoverageDir) {
          const { result } = await post("Profiler.takePreciseCoverage");
          await post("Profiler.stopPreciseCoverage");
          writeFileSync(
            join(
              options.operationCoverageDir,
              `${diagnosticName}.coverage.json`
            ),
            JSON.stringify(result)
          );
        }
        deepStrictEqual(
          canonical(last),
          canonical(workload.expected),
          `${workload.name}/${variant}: result changed`
        );
        const sorted = [...samplesMs].sort((a, b) => a - b);
        const percentile = (p: number) =>
          sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
        const elapsed = samplesMs.reduce((a, b) => a + b, 0);
        timings.push({
          operation: workload.name,
          variant,
          redisCommands,
          contextChildren: (ctx.getOrUndefined("childContexts") ?? []).length,
          samplesMs,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          p99Ms: percentile(0.99),
          meanMs: elapsed / options.iterations,
          sequentialOpsPerSec: (options.iterations * 1000) / elapsed,
          cpuUserUsPerOperation: cpuUsage.user / options.iterations,
          cpuSystemUsPerOperation: cpuUsage.system / options.iterations,
        });
      }
    }
    return {
      size: options.size,
      matches: options.matches,
      payloadBytes: options.payloadBytes,
      iterations: options.iterations,
      warmup: options.warmup,
      round: options.round ?? 0,
      gcBeforeEachBlock: typeof globalThis.gc === "function",
      server: (await client.info("server"))
        .split("\n")
        .find((line) => line.startsWith("redis_version:"))
        ?.trim(),
      verifiedOperations: workloads
        .filter(
          (workload) =>
            !options.operations || options.operations.includes(workload.name)
        )
        .map((workload) => workload.name),
      diagnostics: options.operationProfileDir
        ? "operation CPU profiles"
        : options.operationCoverageDir
          ? "operation precise coverage"
          : undefined,
      timings,
    };
  } finally {
    inspector?.disconnect();
    const client = adapter.client;
    try {
      if (client.isOpen) {
        for await (const keys of client.scanIterator({
          MATCH: `${prefix}:*`,
          COUNT: 500,
        }))
          if (keys.length) await client.del(keys);
      }
    } finally {
      await adapter.shutdown();
    }
  }
}
