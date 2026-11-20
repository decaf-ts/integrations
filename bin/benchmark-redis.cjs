#!/usr/bin/env node
/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { spawnSync } = require("node:child_process");
const {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
} = require("node:fs");
const { join, dirname } = require("node:path");
const { tmpdir, cpus, totalmem } = require("node:os");

const root = join(__dirname, "..");
const options = {};
for (let i = 2; i < process.argv.length; i++) {
  const match = /^--([a-z-]+)(?:=(.*))?$/.exec(process.argv[i]);
  if (!match) throw new Error(`Unknown argument: ${process.argv[i]}`);
  options[match[1]] = match[2] ?? process.argv[++i];
}
for (const key of Object.keys(options))
  if (!["baseline-ref", "sizes", "iterations", "repeat", "out"].includes(key))
    throw new Error(`Unknown option: --${key}`);
const sizes = (options.sizes ?? "1000,10000").split(",").map(Number);
const iterations = Number(options.iterations ?? 10);
const repeat = Number(options.repeat ?? 3);
if (
  [...sizes, iterations, repeat].some((n) => !Number.isSafeInteger(n) || n < 1)
)
  throw new Error("Sizes, iterations and repeat must be positive integers");

function git(args) {
  const child = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (child.status !== 0) throw new Error(child.stderr);
  return child.stdout.trimEnd();
}

// Extract the actual old implementation, without modifying the working tree or
// maintaining a hand-written imitation of the baseline query engine.
const baselineRef = git([
  "rev-parse",
  "--verify",
  `${options["baseline-ref"] ?? "HEAD"}^{commit}`,
]);
const temp = mkdtempSync(join(tmpdir(), "decaf-redis-bench-"));
const baseline = join(temp, "baseline");
const results = [];
try {
  mkdirSync(baseline, { recursive: true });
  writeFileSync(
    join(baseline, "package.json"),
    JSON.stringify({ type: "module" })
  );
  symlinkSync(
    join(root, "node_modules"),
    join(baseline, "node_modules"),
    "dir"
  );
  for (const file of git([
    "ls-tree",
    "-r",
    "--name-only",
    baselineRef,
    "src/redis",
  ])
    .split("\n")
    .filter(Boolean)) {
    const target = join(baseline, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git(["show", `${baselineRef}:${file}`]));
  }
  for (const size of sizes) {
    for (let run = 1; run <= repeat; run++) {
      // Alternate order to reduce cache/thermal bias.
      for (const variant of run % 2
        ? ["baseline", "indexed"]
        : ["indexed", "baseline"]) {
        const out = join(temp, `${variant}-${size}-${run}.json`);
        process.stdout.write(
          `${variant}: ${size} records, repeat ${run}/${repeat} ... `
        );
        const child = spawnSync(
          process.execPath,
          [
            join(root, "node_modules/jest/bin/jest.js"),
            "--watchman=false",
            "--runInBand",
            "--testRegex",
            "tests/benchmark/redis\\.bench\\.ts$",
            "--coverage=false",
          ],
          {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
            timeout: 660_000,
            env: {
              ...process.env,
              NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --experimental-vm-modules`,
              REDIS_BENCH_MODULE:
                variant === "baseline"
                  ? join(baseline, "src/redis/index.ts")
                  : join(root, "src/redis/index.ts"),
              REDIS_BENCH_SIZE: String(size),
              REDIS_BENCH_ITERATIONS: String(iterations),
              REDIS_BENCH_OUT: out,
              REDIS_BENCH_VARIANT: variant,
            },
          }
        );
        if (child.status !== 0)
          throw new Error(
            `${variant} failed:\n${child.stdout}\n${child.stderr}`
          );
        const result = JSON.parse(readFileSync(out, "utf8"));
        results.push({ ...result, run });
        console.log(
          `equality p50 ${result.cases.equality.p50Ms.toFixed(2)} ms; cold ${result.coldMs.toFixed(2)} ms`
        );
      }
    }
  }
  const median = (ns) =>
    [...ns].sort((a, b) => a - b)[Math.floor(ns.length / 2)];
  const rows = [];
  for (const size of sizes) {
    for (const name of Object.keys(results[0].cases)) {
      const latency = (variant) =>
        median(
          results
            .filter((r) => r.size === size && r.variant === variant)
            .map((r) => r.cases[name].p50Ms)
        );
      const before = latency("baseline"),
        after = latency("indexed");
      rows.push({
        records: size,
        query: name,
        "baseline p50 ms": +before.toFixed(3),
        "indexed p50 ms": +after.toFixed(3),
        speedup: +(before / after).toFixed(2),
      });
    }
  }
  console.table(rows);
  const report = {
    baselineRef,
    node: process.version,
    cpu: cpus()[0]?.model,
    memoryBytes: totalmem(),
    date: new Date().toISOString(),
    sizes,
    iterations,
    repeat,
    results,
    comparison: rows,
  };
  const out =
    options.out ??
    join(root, "workdocs/benchmarks", `redis-${Date.now()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`Results: ${out}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
