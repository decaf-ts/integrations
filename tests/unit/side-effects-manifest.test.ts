import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { it } from "@decaf-ts/for-testing";

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const PACKAGE_JSON = JSON.parse(
  readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")
) as {
  name: string;
  version: string;
  sideEffects?: unknown;
};
const PACKAGE_NAME = PACKAGE_JSON.name;

const EXPECTED_SIDE_EFFECTS = [
  "./lib/esm/erpnext/adapter.js",
  "./lib/cjs/erpnext/adapter.cjs",
  "./lib/esm/erpnext/index.js",
  "./lib/cjs/erpnext/index.cjs",
  "./lib/esm/redis/adapter.js",
  "./lib/cjs/redis/adapter.cjs",
  "./lib/esm/redis/index.js",
  "./lib/cjs/redis/index.cjs",
  "./lib/esm/nest/logging.js",
  "./lib/cjs/nest/logging.cjs",
  "./lib/esm/nest/index.js",
  "./lib/cjs/nest/index.cjs",
  "./lib/esm/sentry/index.js",
  "./lib/cjs/sentry/index.cjs",
  "./lib/esm/sentry/transactional.js",
  "./lib/cjs/sentry/transactional.cjs",
  "./lib/esm/sentry/angular/index.js",
  "./lib/cjs/sentry/angular/index.cjs",
  "./lib/esm/feature-flags/index.js",
  "./lib/cjs/feature-flags/index.cjs",
  "./lib/esm/feature-flags/extensions.js",
  "./lib/cjs/feature-flags/extensions.cjs",
  "./lib/esm/feature-flags/nest/index.js",
  "./lib/cjs/feature-flags/nest/index.cjs",
];

type Probe = {
  name: string;
  specifier: string;
  usedExport: string;
  marker: string;
  markerFile: string;
  prelude: (kind: "esm" | "cjs") => string;
  body: string;
};

const PROBES: Probe[] = [
  {
    name: "erpnext",
    specifier: `${PACKAGE_NAME}/erpnext`,
    usedExport: "ERPNextAdapter",
    marker: "erpnext.customer.name.label",
    markerFile: "lib/esm/erpnext/models/ERPNextCustomer.model.js",
    prelude: (kind) =>
      kind === "esm"
        ? `import { ERPNextAdapter as USED } from ${JSON.stringify(`${PACKAGE_NAME}/erpnext`)};\nimport { Decoration } from "@decaf-ts/decoration";\n`
        : `const { ERPNextAdapter: USED } = require(${JSON.stringify(`${PACKAGE_NAME}/erpnext`)});\nconst { Decoration } = require("@decaf-ts/decoration");\n`,
    body: `const decorators = Decoration.decorators || {};
console.log("__PROBE__" + JSON.stringify({
  used: typeof USED,
  ownership: Object.keys(decorators["ownership.created-by"] || {}).sort(),
}));`,
  },
  {
    name: "redis",
    specifier: `${PACKAGE_NAME}/redis`,
    usedExport: "RedisAdapter",
    marker: "Redis connection failed after",
    markerFile: "lib/esm/redis/RedisTransport.js",
    prelude: (kind) =>
      kind === "esm"
        ? `import { RedisAdapter as USED } from ${JSON.stringify(`${PACKAGE_NAME}/redis`)};\nimport { Decoration } from "@decaf-ts/decoration";\n`
        : `const { RedisAdapter: USED } = require(${JSON.stringify(`${PACKAGE_NAME}/redis`)});\nconst { Decoration } = require("@decaf-ts/decoration");\n`,
    body: `const decorators = Decoration.decorators || {};
console.log("__PROBE__" + JSON.stringify({
  used: typeof USED,
  ownership: Object.keys(decorators["ownership.created-by"] || {}).sort(),
}));`,
  },
  {
    name: "nest",
    specifier: `${PACKAGE_NAME}/nest`,
    usedExport: "KeycloakModule",
    marker: "auth-namespace",
    markerFile: "lib/esm/nest/decorators.js",
    prelude: (kind) =>
      kind === "esm"
        ? `import { KeycloakModule as USED } from ${JSON.stringify(`${PACKAGE_NAME}/nest`)};\nimport { logParameterRegistry } from "@decaf-ts/logging";\n`
        : `const { KeycloakModule: USED } = require(${JSON.stringify(`${PACKAGE_NAME}/nest`)});\nconst { logParameterRegistry } = require("@decaf-ts/logging");\n`,
    body: `const keys = logParameterRegistry.keys();
console.log("__PROBE__" + JSON.stringify({
  used: typeof USED,
  logKeys: ["organization", "user"].filter((key) => keys.includes(key)).sort(),
}));`,
  },
  {
    name: "feature-flags",
    specifier: `${PACKAGE_NAME}/feature-flags`,
    usedExport: "featureFlag",
    marker: "/ofrep/v1/evaluate/flags",
    markerFile: "lib/esm/feature-flags/providers/OfrepProvider.js",
    prelude: (kind) =>
      kind === "esm"
        ? `import { featureFlag as USED } from ${JSON.stringify(`${PACKAGE_NAME}/feature-flags`)};\nimport { Decoration } from "@decaf-ts/decoration";\n`
        : `const { featureFlag: USED } = require(${JSON.stringify(`${PACKAGE_NAME}/feature-flags`)});\nconst { Decoration } = require("@decaf-ts/decoration");\n`,
    body: `const decorators = Decoration.decorators || {};
const extraCount = (key) => {
  const extras = decorators[key]?.decaf?.extras;
  if (!extras) return 0;
  if (typeof extras.size === "number") return extras.size;
  return Array.isArray(extras) ? extras.length : 0;
};
console.log("__PROBE__" + JSON.stringify({
  used: typeof USED,
  tableExtras: extraCount("table"),
  uiguardExtras: extraCount("uiguard"),
  injectExtras: extraCount("inject"),
  requiredExtras: extraCount("required"),
}));`,
  },
  {
    name: "feature-flags-nest",
    specifier: `${PACKAGE_NAME}/feature-flags/nest`,
    usedExport: "FeatureFlagModule",
    marker: "@decaf-ts/for-express",
    markerFile: "lib/esm/feature-flags/express/index.js",
    prelude: (kind) =>
      kind === "esm"
        ? `import { FeatureFlagModule as USED, getFeatureFlagNestStatus as STATUS } from ${JSON.stringify(`${PACKAGE_NAME}/feature-flags/nest`)};\nimport { getRouteGateEvaluator } from "@decaf-ts/for-nest";\n`
        : `const { FeatureFlagModule: USED, getFeatureFlagNestStatus: STATUS } = require(${JSON.stringify(`${PACKAGE_NAME}/feature-flags/nest`)});\nconst { getRouteGateEvaluator } = require("@decaf-ts/for-nest");\n`,
    body: `(async () => {
const waitForInstalled = async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const installed = getRouteGateEvaluator();
    if (typeof installed === "function") return installed;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return getRouteGateEvaluator();
};
const installedEvaluator = await waitForInstalled();
const status = STATUS();
console.log("__PROBE__" + JSON.stringify({
  used: typeof USED,
  evaluator: typeof installedEvaluator,
  installed: status.routeGate.installed,
  source: status.routeGate.source,
  evaluatorKind: status.routeGate.evaluator,
  framework: status.routeGate.framework,
}));
})();`,
  },
];

function sourceModuleForEntry(entry: string): string | undefined {
  if (entry.startsWith("./lib/esm/")) {
    return entry.replace("./lib/esm/", "./src/").replace(/\.js$/, ".ts");
  }
  if (entry.startsWith("./lib/cjs/")) {
    return entry.replace("./lib/cjs/", "./src/").replace(/\.cjs$/, ".ts");
  }
  return undefined;
}

function linkDependencies(consumer: string): void {
  const srcNm = path.join(PACKAGE_ROOT, "node_modules");
  const destNm = path.join(consumer, "node_modules");
  for (const entry of readdirSync(srcNm)) {
    if (entry.startsWith(".")) continue;
    const src = path.join(srcNm, entry);
    if (entry.startsWith("@")) {
      for (const sub of readdirSync(src)) {
        if (sub.startsWith(".")) continue;
        const dest = path.join(destNm, entry, sub);
        if (existsSync(dest)) continue;
        mkdirSync(path.dirname(dest), { recursive: true });
        symlinkSync(path.join(src, sub), dest, "dir");
      }
    } else {
      const dest = path.join(destNm, entry);
      if (existsSync(dest)) continue;
      symlinkSync(src, dest, "dir");
    }
  }
}

function externalBareImportsPlugin(): Plugin {
  return {
    name: "decaf-external-bare-imports",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^[^./]/ }, (args) => {
        if (
          args.path === PACKAGE_NAME ||
          args.path.startsWith(`${PACKAGE_NAME}/`)
        ) {
          return null;
        }
        return { path: args.path, external: true };
      });
    },
  };
}

function preparePackedConsumer(): string {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "decaf-se-integrations-"));
  const packDir = path.join(tempRoot, "pack");
  mkdirSync(packDir);
  const packOutput = execFileSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir],
    { cwd: PACKAGE_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  const tarball = JSON.parse(packOutput)[0].filename as string;
  execFileSync("tar", ["-xzf", path.join(packDir, tarball), "-C", packDir]);
  const consumer = path.join(tempRoot, "consumer");
  const packageDest = path.join(
    consumer,
    "node_modules",
    ...PACKAGE_NAME.split("/")
  );
  mkdirSync(path.dirname(packageDest), { recursive: true });
  renameSync(path.join(packDir, "package"), packageDest);
  linkDependencies(consumer);
  return tempRoot;
}

async function bundleAndRun(
  tempRoot: string,
  name: string,
  kind: "esm" | "cjs",
  source: string
): Promise<{ bundle: string; probe: any }> {
  const consumer = path.join(tempRoot, "consumer");
  const extension = kind === "esm" ? "mjs" : "cjs";
  const entryPath = path.join(consumer, `entry-${name}-${kind}.${extension}`);
  const outfile = path.join(consumer, `out-${name}-${kind}.${extension}`);
  writeFileSync(entryPath, source);
  await build({
    entryPoints: [entryPath],
    bundle: true,
    platform: "node",
    format: kind,
    outfile,
    logLevel: "silent",
    plugins: [externalBareImportsPlugin()],
    absWorkingDir: consumer,
  });
  const bundle = readFileSync(outfile, "utf8");
  const run = spawnSync(process.execPath, [outfile], {
    cwd: consumer,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  if (run.status !== 0) {
    throw new Error(
      `${name} ${kind} bundle exited ${run.status}: ${run.stderr || run.stdout}`
    );
  }
  const line = run.stdout
    .trim()
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith("__PROBE__"));
  if (!line) {
    throw new Error(`${name} ${kind} probe output missing: ${run.stdout}`);
  }
  return {
    bundle,
    probe: JSON.parse(line.slice("__PROBE__".length)),
  };
}

function probeSource(probe: Probe, kind: "esm" | "cjs"): string {
  return `${probe.prelude(kind)}${probe.body}`;
}

describe("sideEffects manifest", () => {
  it("declares only the intentional import-time entries as an array", () => {
    expect(Array.isArray(PACKAGE_JSON.sideEffects)).toBe(true);
    expect(PACKAGE_JSON.sideEffects).toEqual(EXPECTED_SIDE_EFFECTS);
  });

  it("maps every declared entry to a built file or source module", () => {
    expect(Array.isArray(PACKAGE_JSON.sideEffects)).toBe(true);
    for (const entry of PACKAGE_JSON.sideEffects as string[]) {
      const builtPath = path.join(PACKAGE_ROOT, entry);
      if (existsSync(builtPath)) continue;
      const sourceModule = sourceModuleForEntry(entry);
      expect(sourceModule).toBeDefined();
      expect(
        existsSync(path.join(PACKAGE_ROOT, sourceModule as string))
      ).toBe(true);
    }
  });
});

describe("packed consumer sideEffects probes", () => {
  let tempRoot: string | undefined;

  beforeAll(() => {
    tempRoot = preparePackedConsumer();
  });

  afterAll(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    expect(tempRoot && existsSync(tempRoot)).toBeFalsy();
    tempRoot = undefined;
  });

  it("keeps unused-export markers present in the shipped package", () => {
    for (const probe of PROBES) {
      const markerPath = path.join(PACKAGE_ROOT, probe.markerFile);
      expect(existsSync(markerPath)).toBe(true);
      expect(readFileSync(markerPath, "utf8")).toContain(probe.marker);
    }
  });

  for (const probe of PROBES) {
    for (const kind of ["esm", "cjs"] as const) {
      it(`preserves ${probe.name} import-time registration in a bundled ${kind} consumer`, async () => {
        const { probe: result } = await bundleAndRun(
          tempRoot as string,
          probe.name,
          kind,
          probeSource(probe, kind)
        );
        expect(result.used).toBe("function");
        if (probe.name === "nest") {
          expect(result.logKeys).toEqual(["organization", "user"]);
        } else if (probe.name === "feature-flags") {
          expect(result.tableExtras).toBeGreaterThan(0);
          expect(result.uiguardExtras).toBeGreaterThan(0);
          expect(result.injectExtras).toBeGreaterThan(0);
          expect(result.requiredExtras).toBeGreaterThan(0);
        } else if (probe.name === "feature-flags-nest") {
          expect(result.evaluator).toBe("function");
          expect(result.installed).toBe(true);
          expect(result.source).toBe("default");
          expect(result.evaluatorKind).toBe("feature-flag-runtime");
          expect(result.framework).toBe("nest");
        } else {
          expect(result.ownership).toContain(probe.name);
        }
      });
    }

    it(`tree-shakes unused exports from the bundled ESM ${probe.name} consumer`, async () => {
      const { bundle } = await bundleAndRun(
        tempRoot as string,
        probe.name,
        "esm",
        probeSource(probe, "esm")
      );
      expect(bundle).not.toContain(probe.marker);
    });
  }
});
