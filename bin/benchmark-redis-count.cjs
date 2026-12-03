#!/usr/bin/env node
/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { tmpdir, cpus } = require("node:os");
const { createHash } = require("node:crypto");
const ts = require("typescript");

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i]?.replace(/^--/, "");
  if (
    ![
      "baseline-ref",
      "module",
      "rounds",
      "iterations",
      "warmup",
      "size",
      "out",
      "operations",
      "variant-order",
    ].includes(key) ||
    process.argv[i + 1] === undefined
  )
    throw new Error(`Unknown or incomplete argument: ${process.argv[i]}`);
  args[key] = process.argv[i + 1];
}
if (!/^[a-f\d]{7,40}$/i.test(args["baseline-ref"] || ""))
  throw new Error(
    "--baseline-ref must name the pre-date-change decorator-validation Git commit (hex SHA)"
  );
const rounds = Number(args.rounds ?? 6),
  iterations = Number(args.iterations ?? 5000),
  warmup = Number(args.warmup ?? 3000),
  size = Number(args.size ?? 10000);
if (
  ![rounds, iterations, size].every((n) => Number.isSafeInteger(n) && n > 0) ||
  !Number.isSafeInteger(warmup) ||
  warmup < 0
)
  throw new Error(
    "rounds, iterations and size must be positive integers; warmup must be non-negative"
  );
const root = path.join(__dirname, "..");
const operations = (args.operations || "count").split(",");
const variantOrder = args["variant-order"] || "rotate";
if (
  !operations.includes("count") ||
  !operations.every((name) =>
    ["read", "count", "equality", "membership", "due", "pagination"].includes(
      name
    )
  )
)
  throw new Error(
    "--operations must include count and use known benchmark operations"
  );
if (!["rotate", "fixed"].includes(variantOrder))
  throw new Error("--variant-order must be rotate or fixed");
const moduleRoot = fs.realpathSync(
  args.module ||
    path.resolve(
      path.dirname(require.resolve("@decaf-ts/decorator-validation")),
      "../.."
    )
);
const output = path.resolve(
  args.out || path.join(root, "workdocs/benchmarks/redis-count-audit.json")
);
const temp = fs.mkdtempSync(path.join(tmpdir(), "decaf-count-control-"));
const hashes = {};
const sha = (value) => createHash("sha256").update(value).digest("hex");
const checkedSpawn = (command, argv, options) => {
  const result = spawnSync(command, argv, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${result.stdout}\n${result.stderr}`);
  return result.stdout;
};
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b),
    middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};
const labels = ["legacy", "current", "plainA", "plainB"];
const records = [];
try {
  for (const mode of ["legacy", "current"]) {
    for (const [name, directory] of [
      ["dates", "utils"],
      ["decorators", "validation"],
    ]) {
      const relative = `src/${directory}/${name}.ts`;
      const source =
        mode === "legacy"
          ? checkedSpawn("git", [
              "-C",
              moduleRoot,
              "show",
              `${args["baseline-ref"]}:${relative}`,
            ])
          : fs.readFileSync(path.join(moduleRoot, relative), "utf8");
      if (
        mode === "legacy" &&
        name === "dates" &&
        !source.includes("new Proxy")
      )
        throw new Error(
          "Baseline does not contain the original date binding implementation"
        );
      hashes[`${mode}/${relative}`] = sha(source);
      const filename = path.join(
        moduleRoot,
        "lib/cjs",
        directory,
        `${name}.cjs`
      );
      let compiled = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          useDefineForClassFields: false,
          esModuleInterop: true,
        },
      }).outputText;
      compiled = compiled.replace(/require\("(\.[^"]+)"\)/g, (_, id) => {
        const target = path.resolve(path.dirname(filename), id);
        const resolved = fs.existsSync(`${target}.cjs`)
          ? `${target}.cjs`
          : path.join(target, "index.cjs");
        if (!fs.existsSync(resolved))
          throw new Error(`Missing built dependency: ${resolved}`);
        return `require(${JSON.stringify(resolved)})`;
      });
      fs.writeFileSync(path.join(temp, `${name}-${mode}.cjs`), compiled);
    }
  }
  const preload = path.join(temp, "preload.cjs");
  fs.writeFileSync(
    preload,
    `const fs=require('node:fs'),Module=require('node:module');
const mode=process.env.DECAF_COUNT_DATE_MODE;
const base=${JSON.stringify(path.join(moduleRoot, "lib/cjs"))},temp=${JSON.stringify(temp)};
const targets=new Map([[base+'/utils/dates.cjs',temp+'/dates-'+mode+'.cjs'],[base+'/validation/decorators.cjs',temp+'/decorators-'+mode+'.cjs']]);
const original=Module._extensions['.cjs']||Module._extensions['.js'],loaded=new Set();
Module._extensions['.cjs']=function(mod,filename){const file=targets.get(filename);if(!file)return original(mod,filename);loaded.add(filename);mod._compile(fs.readFileSync(file,'utf8'),filename)};
if(process.argv[1]?.endsWith('/run.cjs'))process.on('exit',()=>{if(loaded.size!==2){console.error('Both date control modules must load');process.exitCode=1}});
`
  );
  for (let round = 0; round < rounds; round++) {
    const offset = round % labels.length,
      order = [...labels.slice(offset), ...labels.slice(0, offset)];
    for (const label of order) {
      process.stdout.write(`Round ${round + 1}/${rounds} ${label} ... `);
      const file = path.join(temp, `${round}-${label}.json`);
      const env = { ...process.env, DECAF_COUNT_DATE_MODE: label };
      if (label === "legacy" || label === "current")
        env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --require=${JSON.stringify(preload)}`;
      checkedSpawn(
        process.execPath,
        [
          path.join(root, "bin/benchmark-redis-native.cjs"),
          "--operations",
          operations.join(","),
          "--sizes",
          String(size),
          "--iterations",
          String(iterations),
          "--warmup",
          String(warmup),
          "--round-offset",
          String(variantOrder === "fixed" ? 0 : round),
          "--repeat",
          "1",
          "--out",
          file,
        ],
        { cwd: root, env, timeout: 300000 }
      );
      const result = JSON.parse(fs.readFileSync(file, "utf8"));
      records.push({
        round,
        label,
        order: order.indexOf(label),
        comparison: result.comparison.find((row) => row.operation === "count"),
        timings: result.results[0].timings
          .filter((row) => row.operation === "count")
          .map(({ samplesMs, ...stats }) => ({
            ...stats,
            sampleCount: samplesMs.length,
            samplesSha256: sha(JSON.stringify(samplesMs)),
          })),
      });
      console.log("count and command sequence verified");
    }
  }
  const summary = labels.map((label) => ({
    label,
    ...Object.fromEntries(
      ["native", "adapter", "repository"].map((variant) => [
        `${variant}P50Ms`,
        median(
          records
            .filter((r) => r.label === label)
            .map((r) => r.comparison[`${variant}P50Ms`])
        ),
      ])
    ),
  }));
  const comparisons = [
    ["legacy", "current"],
    ["plainA", "plainB"],
    ["current", "plainA"],
  ].map(([before, after]) => ({
    before,
    after,
    variants: ["native", "adapter", "repository"].map((variant) => {
      const key = `${variant}P50Ms`,
        b = summary.find((r) => r.label === before)[key],
        a = summary.find((r) => r.label === after)[key];
      return {
        variant,
        beforeP50Ms: b,
        afterP50Ms: a,
        changePercent: 100 * (a / b - 1),
        pairs: Array.from({ length: rounds }, (_, round) => {
          const b = records.find((r) => r.round === round && r.label === before)
            .comparison[key];
          const a = records.find((r) => r.round === round && r.label === after)
            .comparison[key];
          return {
            round,
            beforeP50Ms: b,
            afterP50Ms: a,
            changePercent: 100 * (a / b - 1),
          };
        }),
      };
    }),
  }));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(
    output,
    JSON.stringify(
      {
        date: new Date().toISOString(),
        node: process.version,
        cpu: cpus()[0]?.model,
        cpuAffinity: fs.existsSync("/proc/self/status")
          ? fs
              .readFileSync("/proc/self/status", "utf8")
              .match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]
          : undefined,
        baselineRef: args["baseline-ref"],
        sourceSha256: hashes,
        size,
        iterations,
        warmup,
        rounds,
        operations,
        variantOrder,
        methodology:
          "Count-focused matched-source compilation/loading; legacy/current differ only in the two date modules. Plain A/B run identical built production code as a noise control; matched-current/plain A checks loader effects. Process condition order rotates; native/adapter/repository block order follows variantOrder. Optional preceding operations reproduce earlier warmup history. Medians of per-process p50 (middle values averaged for even rounds). Raw sample hashes and distribution summaries retained. Positive changePercent means slower. CPU affinity must be set externally; all child processes inherit it. No production files replaced.",
        summary,
        comparisons,
        records,
      },
      null,
      2
    ) + "\n"
  );
  console.table(summary);
  console.log(`Results: ${output}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
