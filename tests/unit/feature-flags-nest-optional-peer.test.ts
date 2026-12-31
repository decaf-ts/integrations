import { jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

describe("feature-flags/nest optional peer handling", () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it("does not statically import optional Nest peers in the nest subpath", () => {
    const root = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../src/feature-flags/nest"
    );
    const pattern =
      /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:@nestjs\/common|@decaf-ts\/for-nest)["']/;
    for (const file of ["module.ts", "runtime.ts", "index.ts", "evaluator.ts"]) {
      const source = readFileSync(path.join(root, file), "utf8");
      expect(source).not.toMatch(pattern);
    }
  });

  it("keeps subpath import safe and reports a controlled missing-peer error when @decaf-ts/for-nest is unavailable", async () => {
    jest.resetModules();
    jest.unstable_mockModule("@decaf-ts/for-nest", () => {
      throw new Error("Cannot find package '@decaf-ts/for-nest'");
    });
    const { UnsupportedError } = await import("@decaf-ts/core");
    const nest = await import("../../src/feature-flags/nest");

    expect(typeof nest.FeatureFlagModule.forRoot).toBe("function");
    await expect(
      nest.installFeatureFlagNestRouteGateEvaluator()
    ).rejects.toBeInstanceOf(UnsupportedError);
    const dynamicModule = nest.FeatureFlagModule.forRoot();
    await expect(dynamicModule.providers[0].useFactory()).rejects.toBeInstanceOf(
      UnsupportedError
    );
    expect(
      nest.getFeatureFlagNestStatus().routeGate
    ).toMatchObject({
      framework: "nest",
      installed: false,
      source: "none",
      evaluator: "none",
    });
  });

  it("rejects an injected peer module without setRouteGateEvaluator with a controlled error", async () => {
    const { UnsupportedError } = await import("@decaf-ts/core");
    const nest = await import("../../src/feature-flags/nest");

    await expect(
      nest.installFeatureFlagNestRouteGateEvaluator({
        routeGates: {} as any,
      })
    ).rejects.toBeInstanceOf(UnsupportedError);
    await expect(
      nest.installFeatureFlagNestRouteGateEvaluator({
        routeGates: {} as any,
      })
    ).rejects.toThrow(/does not expose setRouteGateEvaluator/);
  });

  it("accepts an injected routeGates peer and reports default status", async () => {
    const nest = await import("../../src/feature-flags/nest");
    let current: any;
    const setter = jest.fn((evaluator: any) => {
      current = evaluator;
    });
    const routeGates = {
      setRouteGateEvaluator: setter,
      getRouteGateEvaluator: () => current,
    };

    const evaluator = await nest.installFeatureFlagNestRouteGateEvaluator({
      routeGates,
    });
    expect(typeof evaluator).toBe("function");
    expect(setter).toHaveBeenCalledWith(evaluator);
    expect(nest.getFeatureFlagNestStatus().routeGate).toEqual({
      framework: "nest",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("passes routeGates through FeatureFlagModule.forRoot and installs via its provider", async () => {
    const nest = await import("../../src/feature-flags/nest");
    let current: any;
    const setter = jest.fn((evaluator: any) => {
      current = evaluator;
    });
    const routeGates = {
      setRouteGateEvaluator: setter,
      getRouteGateEvaluator: () => current,
    };

    const dynamicModule = nest.FeatureFlagModule.forRoot({ routeGates });
    expect(dynamicModule.module).toBe(nest.FeatureFlagModule);
    expect(dynamicModule.providers).toHaveLength(1);
    await dynamicModule.providers[0].useFactory();
    expect(typeof current).toBe("function");
  });
});
