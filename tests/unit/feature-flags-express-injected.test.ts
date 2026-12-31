import { jest } from "@jest/globals";
import type { RouteGateEvaluator } from "@decaf-ts/for-http/server";

describe("feature-flags/express injected routeGates without getter", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("installs through an injected routeGates module that exposes only setRouteGateEvaluator", async () => {
    let current: RouteGateEvaluator | undefined;
    const setter = jest.fn((evaluator: RouteGateEvaluator | undefined) => {
      current = evaluator;
    });
    const routeGates = { setRouteGateEvaluator: setter };
    const expressModule = await import("../../src/feature-flags/express");

    const installed = await expressModule.installFeatureFlagExpressRouteGateEvaluator(
      { routeGates }
    );
    expect(typeof installed).toBe("function");
    expect(setter).toHaveBeenCalledWith(installed);
    expect(current).toBe(installed);
    expect(expressModule.getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });
});
