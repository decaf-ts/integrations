import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@jest/globals";
import * as expressPublic from "../../src/feature-flags/express";
import { createFeatureFlagRouteGateEvaluator as evaluatorFromFile } from "../../src/feature-flags/express/evaluator";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

type Gate = {
  keys?: string[];
  match?: "any" | "all";
  phase?: "request" | "bootstrap";
  hideAs?: 403 | 404;
  source?: string;
};

function gate(keys: string[], overrides: Partial<Gate> = {}): any {
  return {
    keys,
    match: "any",
    phase: "request",
    hideAs: 404,
    source: "controller",
    ...overrides,
  };
}

function context(overrides: Record<string, unknown> = {}): any {
  return { phase: "request", ...overrides };
}

function runBuiltProbe(kind: "esm" | "cjs"): any {
  const script = `
    const createFeatureFlagRouteGateEvaluator = ${
      kind === "esm"
        ? `(await import("@decaf-ts/integrations/feature-flags/express")).createFeatureFlagRouteGateEvaluator`
        : `require("@decaf-ts/integrations/feature-flags/express").createFeatureFlagRouteGateEvaluator`
    };
    const evaluator = createFeatureFlagRouteGateEvaluator({
      getBooleanValue: (key, fallback = false) =>
        key === "alpha" ? true : key === "beta" ? false : fallback,
    });
    const evaluate = (keys, match = "any") =>
      evaluator(
        { keys, match, phase: "request", hideAs: 404, source: "controller" },
        { phase: "request" }
      );
    console.log("__PROBE__" + JSON.stringify({
      type: typeof createFeatureFlagRouteGateEvaluator,
      any: evaluate(["alpha", "beta"]),
      all: evaluate(["alpha", "beta"], "all"),
      empty: evaluate([]),
      missing: evaluate(["gamma"]),
    }));
  `;
  const args =
    kind === "esm"
      ? ["--input-type=module", "-e", script]
      : ["-e", script];
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (result.status !== 0) {
    throw new Error(
      `built ${kind} subpath probe failed (${result.status}):\n${result.stdout}\n${result.stderr}`
    );
  }
  const line = result.stdout
    .trim()
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith("__PROBE__"));
  if (!line) {
    throw new Error(`built ${kind} subpath probe output missing: ${result.stdout}`);
  }
  return JSON.parse(line.slice("__PROBE__".length));
}

describe("feature-flags/express public createFeatureFlagRouteGateEvaluator export", () => {
  it("re-exports the evaluator from the public source entry with matching semantics", () => {
    expect(expressPublic.createFeatureFlagRouteGateEvaluator).toBe(
      evaluatorFromFile
    );
    expect(typeof expressPublic.createFeatureFlagRouteGateEvaluator).toBe(
      "function"
    );

    const evaluator = expressPublic.createFeatureFlagRouteGateEvaluator({
      getBooleanValue: (key: string, fallback = false) =>
        key === "alpha" ? true : key === "beta" ? false : fallback,
    });
    expect(evaluator(gate(["alpha", "beta"]), context())).toBe(true);
    expect(
      evaluator(gate(["alpha", "beta"], { match: "all" }), context())
    ).toBe(false);
    expect(evaluator(gate([]), context())).toBe(true);
    expect(evaluator(gate(["gamma"]), context())).toBe(false);

    const lazyEvaluator = expressPublic.createFeatureFlagRouteGateEvaluator(
      () => ({
        getBooleanValue: (key: string) => key === "alpha",
      })
    );
    expect(lazyEvaluator(gate(["alpha"]), context())).toBe(true);
    expect(lazyEvaluator(gate(["beta"]), context())).toBe(false);
  });

  it.each(["esm", "cjs"] as const)(
    "exposes the evaluator from the built %s subpath with matching semantics",
    (kind) => {
      expect(runBuiltProbe(kind)).toEqual({
        type: "function",
        any: true,
        all: false,
        empty: true,
        missing: false,
      });
    }
  );
});
