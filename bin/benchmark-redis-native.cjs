#!/usr/bin/env node
/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { spawnSync } = require("node:child_process");
const {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  existsSync,
} = require("node:fs");
const { join, dirname } = require("node:path");
const { tmpdir, cpus } = require("node:os");
const ts = require("typescript");

const root = join(__dirname, "..");
const options = {};
for (let i = 2; i < process.argv.length; i++) {
  const match = /^--([a-z-]+)(?:=(.*))?$/.exec(process.argv[i]);
  if (!match) throw new Error(`Unknown argument: ${process.argv[i]}`);
  options[match[1]] = match[2] ?? process.argv[++i];
}
for (const key of Object.keys(options))
  if (
    ![
      "sizes",
      "iterations",
      "warmup",
      "repeat",
      "matches",
      "payload-bytes",
      "out",
      "profile-dir",
      "metadata-cache",
      "operations",
      "round-offset",
      "operation-profile-dir",
      "operation-coverage-dir",
    ].includes(key)
  )
    throw new Error(`Unknown option: --${key}`);
const sizes = (options.sizes ?? "1000,10000").split(",").map(Number);
const iterations = Number(options.iterations ?? 200);
const warmup = Number(options.warmup ?? 30);
const repeat = Number(options.repeat ?? 3);
const matches = Number(options.matches ?? 10);
const payloadBytes = Number(options["payload-bytes"] ?? 512);
const metadataCache = options["metadata-cache"] ?? "on";
const roundOffset = Number(options["round-offset"] ?? 0);
const operations = options.operations?.split(",");
if (!Number.isSafeInteger(roundOffset) || roundOffset < 0)
  throw new Error("--round-offset must be a non-negative integer");
if (
  [
    options["profile-dir"],
    options["operation-profile-dir"],
    options["operation-coverage-dir"],
  ].filter(Boolean).length > 1
)
  throw new Error("Choose one profiling or coverage mode per run");
if (!["on", "off"].includes(metadataCache))
  throw new Error("--metadata-cache must be on or off");
if (
  [...sizes, iterations, repeat, matches, payloadBytes].some(
    (n) => !Number.isSafeInteger(n) || n < 1
  ) ||
  !Number.isSafeInteger(warmup) ||
  warmup < 0
)
  throw new Error(
    "Sizes/iterations/repeat/matches/payload-bytes must be positive integers; warmup must be non-negative"
  );
const builtRedis = join(root, "lib/cjs/redis/index.cjs");
if (!existsSync(builtRedis))
  throw new Error("Run npm run build before this benchmark");
const temp = mkdtempSync(join(tmpdir(), "decaf-redis-native-"));
if (options["profile-dir"])
  mkdirSync(options["profile-dir"], { recursive: true });
const results = [];
try {
  symlinkSync(join(root, "node_modules"), join(temp, "node_modules"), "dir");
  const source = readFileSync(
    join(root, "tests/benchmark/redis-native.harness.ts"),
    "utf8"
  );
  // Run the same correctness-checked harness under ordinary Node, importing the
  // built package. Jest's VM/transformation overhead is excluded from timings.
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
      useDefineForClassFields: false,
    },
    transformers: {
      before: [
        (context) => (file) =>
          ts.visitNode(file, function visit(node) {
            if (
              ts.isImportDeclaration(node) &&
              ts.isStringLiteral(node.moduleSpecifier)
            ) {
              const redirects = {
                "../../src/redis": builtRedis,
                "../../src/redis/indexes": join(
                  root,
                  "lib/cjs/redis/indexes.cjs"
                ),
              };
              const target = redirects[node.moduleSpecifier.text];
              if (target)
                return ts.factory.updateImportDeclaration(
                  node,
                  node.modifiers,
                  node.importClause,
                  ts.factory.createStringLiteral(target),
                  node.attributes
                );
            }
            return ts.visitEachChild(node, visit, context);
          }),
      ],
    },
  });
  const harness = join(temp, "harness.cjs");
  writeFileSync(harness, compiled.outputText);
  const childFile = join(temp, "run.cjs");
  writeFileSync(
    childFile,
    `${
      metadataCache === "off"
        ? `require(${JSON.stringify(join(root, "tests/benchmark/metadata-uncached.cjs"))}).installUncachedMetadataLookup();\n`
        : ""
    }const {runRedisNativeBenchmark}=require('./harness.cjs');
const {writeFileSync}=require('node:fs');
runRedisNativeBenchmark({...JSON.parse(process.env.REDIS_NATIVE_OPTIONS),url:process.env.REDIS_URL||'redis://127.0.0.1:6379'})
 .then(result=>writeFileSync(process.env.REDIS_NATIVE_OUT,JSON.stringify(result)))
 .catch(error=>{console.error(error);process.exitCode=1});\n`
  );
  for (const size of sizes) {
    for (let round = 0; round < repeat; round++) {
      const output = join(temp, `result-${size}-${round}.json`);
      process.stdout.write(
        `${size} records, repeat ${round + 1}/${repeat} ... `
      );
      const child = spawnSync(
        process.execPath,
        [
          "--expose-gc",
          ...(options["profile-dir"]
            ? ["--cpu-prof", `--cpu-prof-dir=${options["profile-dir"]}`]
            : []),
          childFile,
        ],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 300_000,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            ...process.env,
            REDIS_NATIVE_OUT: output,
            REDIS_NATIVE_OPTIONS: JSON.stringify({
              size,
              iterations,
              warmup,
              matches,
              payloadBytes,
              round: round + roundOffset,
              operations,
              operationProfileDir: options["operation-profile-dir"],
              operationCoverageDir: options["operation-coverage-dir"],
            }),
          },
        }
      );
      if (child.status !== 0)
        throw new Error(
          `Benchmark failed (${child.signal ?? child.status}):\n${child.stdout}\n${child.stderr}`
        );
      results.push(JSON.parse(readFileSync(output, "utf8")));
      console.log("identical results and Redis command sequences verified");
    }
  }
  const median = (values) =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const comparison = [];
  for (const size of sizes) {
    for (const operation of results[0].verifiedOperations) {
      const p50 = (variant) =>
        median(
          results
            .filter((r) => r.size === size)
            .map(
              (r) =>
                r.timings.find(
                  (t) => t.operation === operation && t.variant === variant
                ).p50Ms
            )
        );
      const native = p50("native"),
        adapter = p50("adapter"),
        repository = p50("repository");
      comparison.push({
        records: size,
        operation,
        nativeP50Ms: native,
        adapterP50Ms: adapter,
        repositoryP50Ms: repository,
        adapterOverheadUs: (adapter - native) * 1000,
        repositoryOverheadUs: (repository - native) * 1000,
        repositoryToNativeRatio: repository / native,
      });
    }
  }
  console.table(
    comparison.map((row) => ({
      records: row.records,
      operation: row.operation,
      "native ms": +row.nativeP50Ms.toFixed(4),
      "adapter ms": +row.adapterP50Ms.toFixed(4),
      "repository ms": +row.repositoryP50Ms.toFixed(4),
      "adapter +µs": +row.adapterOverheadUs.toFixed(1),
      "repository +µs": +row.repositoryOverheadUs.toFixed(1),
      "repo/native": +row.repositoryToNativeRatio.toFixed(2),
    }))
  );
  const output =
    options.out ??
    join(root, "workdocs/benchmarks", `redis-native-${Date.now()}.json`);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(
    output,
    JSON.stringify(
      {
        date: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model,
        cpuAffinity: existsSync("/proc/self/status")
          ? readFileSync("/proc/self/status", "utf8").match(
              /^Cpus_allowed_list:\s*(.+)$/m
            )?.[1]
          : undefined,
        profiled: Boolean(
          options["profile-dir"] ||
          options["operation-profile-dir"] ||
          options["operation-coverage-dir"]
        ),
        metadataCache,
        operations,
        roundOffset,
        methodology: {
          runtime: "compiled CommonJS on Node; no Jest timing instrumentation",
          variants: ["native", "adapter", "repository"],
          equivalent:
            "identical records, codec, connection, index Lua, command sequence, sorting, result fields and pagination counts",
          context:
            "Decaf paths reuse explicit context flags; child context trees reset outside timing for each simulated request; setup and backfill excluded",
          ordering: "variant block order rotates by operation and repetition",
          validation:
            "full domain results checked against independent fixtures before and after every block; Redis command sequences asserted before warmup",
          metadataLookup:
            metadataCache === "off"
              ? "pre-cache Metadata.get algorithm installed only in benchmark child processes; all other code identical"
              : "linked decoration Metadata.get implementation with resolved lookup caching",
        },
        sizes,
        iterations,
        warmup,
        repeat,
        matches,
        payloadBytes,
        comparison,
        results,
      },
      null,
      2
    ) + "\n"
  );
  console.log(`Results: ${output}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
