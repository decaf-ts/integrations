import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "@jest/globals";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

function runBuiltProbe(script: string): any {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "" },
    }
  );
  if (result.status !== 0) {
    throw new Error(
      `built subpath probe failed (${result.status}):\n${result.stdout}\n${result.stderr}`
    );
  }
  const line = result.stdout
    .trim()
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith("__PROBE__"));
  if (!line) {
    throw new Error(`built subpath probe output missing: ${result.stdout}`);
  }
  return JSON.parse(line.slice("__PROBE__".length));
}

describe("feature-flags route-gate subpath default installation", () => {
  const script = `
    import { getRouteGateEvaluator as getNestEvaluator } from "@decaf-ts/for-nest";
    import { getRouteGateEvaluator as getExpressEvaluator } from "@decaf-ts/for-express";

    const main = await import("@decaf-ts/integrations/feature-flags");
    const before = {
      mainFeatureFlag: typeof main.featureFlag,
      nestRouteGate: typeof getNestEvaluator(),
      expressRouteGate: typeof getExpressEvaluator(),
    };

    const nest = await import("@decaf-ts/integrations/feature-flags/nest");
    await nest.installFeatureFlagNestRouteGateEvaluator();
    const nestAfter = {
      routeGate: typeof getNestEvaluator(),
      status: nest.getFeatureFlagNestStatus().routeGate,
    };

    const express = await import("@decaf-ts/integrations/feature-flags/express");
    const expressBefore = typeof getExpressEvaluator();
    const expressEvaluator = await express.installFeatureFlagExpressRouteGateEvaluator();
    const expressAfter = {
      beforeInstall: expressBefore,
      routeGate: typeof getExpressEvaluator(),
      sameEvaluator: getExpressEvaluator() === expressEvaluator,
      status: express.getFeatureFlagExpressStatus().routeGate,
    };

    console.log("__PROBE__" + JSON.stringify({ before, nestAfter, expressAfter }));
  `;

  it("requires the built lib output for packaged probes", () => {
    expect(existsSync(path.join(ROOT, "lib/esm/feature-flags/nest/index.js"))).toBe(
      true
    );
    expect(
      existsSync(path.join(ROOT, "lib/esm/feature-flags/express/index.js"))
    ).toBe(true);
  });

  it("keeps the main feature-flags entry free of route-gate installation while both subpaths install usable evaluators", () => {
    const probe = runBuiltProbe(script);

    expect(probe.before).toEqual({
      mainFeatureFlag: "function",
      nestRouteGate: "undefined",
      expressRouteGate: "undefined",
    });
    expect(probe.nestAfter).toEqual({
      routeGate: "function",
      status: {
        framework: "nest",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
    expect(probe.expressAfter).toEqual({
      beforeInstall: "undefined",
      routeGate: "function",
      sameEvaluator: true,
      status: {
        framework: "express",
        installed: true,
        source: "default",
        evaluator: "feature-flag-runtime",
      },
    });
  });

  it("keeps the main feature-flags source entry graph free of nest/express imports", async () => {
    const { readFileSync } = await import("node:fs");
    const entry = path.join(ROOT, "src/feature-flags/index.ts");
    const seen = new Set<string>();
    const queue = [entry];
    const importPattern =
      /(?:from\s+|require\(\s*|import\(\s*)["']([^"']+)["']/g;

    while (queue.length) {
      const current = queue.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      const content = readFileSync(current, "utf8");
      expect(content).not.toContain("@decaf-ts/for-nest");
      expect(content).not.toContain("@decaf-ts/for-express");
      expect(content).not.toContain("setRouteGateEvaluator");
      let match: RegExpExecArray | null;
      importPattern.lastIndex = 0;
      while ((match = importPattern.exec(content))) {
        const specifier = match[1];
        if (!specifier.startsWith(".")) continue;
        const base = path.resolve(path.dirname(current), specifier);
        const candidates = [
          base,
          `${base}.ts`,
          path.join(base, "index.ts"),
          base.replace(/\.js$/, ".ts"),
        ];
        const resolved = candidates.find(
          (candidate) =>
            existsSync(candidate) && statSync(candidate).isFile()
        );
        if (resolved) queue.push(resolved);
      }
    }

    const graph = [...seen].map((file) => file.split(path.sep).join("/"));
    expect(graph.some((file) => file.includes("/feature-flags/nest/"))).toBe(
      false
    );
    expect(graph.some((file) => file.includes("/feature-flags/express/"))).toBe(
      false
    );
  });
});
