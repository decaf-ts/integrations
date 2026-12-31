import { jest } from "@jest/globals";
import {
  getRouteGateEvaluator as getExpressRouteGateEvaluator,
  setRouteGateEvaluator as setExpressRouteGateEvaluator,
} from "@decaf-ts/for-express";
import { FeatureFlagRuntime } from "../../src/feature-flags/engine/FeatureFlagRuntime";
import {
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "../../src/feature-flags/express";

function injectedRouteGates(withGetter = true) {
  let current: any;
  const setter = jest.fn((evaluator: any) => {
    current = evaluator;
  });
  const module: {
    setRouteGateEvaluator: typeof setter;
    getRouteGateEvaluator?: () => any;
  } = {
    setRouteGateEvaluator: setter,
  };
  if (withGetter) {
    module.getRouteGateEvaluator = () => current;
  }
  return {
    module,
    setter,
    get current() {
      return current;
    },
    set(evaluator: any) {
      current = evaluator;
    },
    clear() {
      current = undefined;
      setter.mockClear();
    },
  };
}

const cleanups: Array<() => void> = [];

function resetState(): void {
  FeatureFlagRuntime.reset();
  setExpressRouteGateEvaluator(undefined);
  while (cleanups.length) cleanups.pop()!();
}

describe("feature-flags/express injected routeGates module swaps", () => {
  beforeEach(resetState);
  afterEach(() => {
    resetState();
    jest.restoreAllMocks();
  });

  it("installs a fresh evaluator into a setter-only injected module after the default module", async () => {
    const defaultEvaluator = await installFeatureFlagExpressRouteGateEvaluator();
    expect(getExpressRouteGateEvaluator()).toBe(defaultEvaluator);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });

    const setterOnly = injectedRouteGates(false);
    cleanups.push(() => setterOnly.clear());
    const swapped = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: setterOnly.module,
    });

    expect(swapped).not.toBe(defaultEvaluator);
    expect(typeof swapped).toBe("function");
    expect(setterOnly.setter).toHaveBeenCalledTimes(1);
    expect(setterOnly.setter).toHaveBeenCalledWith(swapped);
    expect(setterOnly.current).toBe(swapped);
    expect(getExpressRouteGateEvaluator()).toBe(defaultEvaluator);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("installs into each successive setter-only injected module and keeps idempotence/force", async () => {
    const first = injectedRouteGates(false);
    const second = injectedRouteGates(false);
    cleanups.push(() => first.clear(), () => second.clear());

    const firstEvaluator = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: first.module,
    });
    const secondEvaluator = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: second.module,
    });

    expect(secondEvaluator).not.toBe(firstEvaluator);
    expect(first.setter).toHaveBeenCalledTimes(1);
    expect(first.current).toBe(firstEvaluator);
    expect(second.setter).toHaveBeenCalledTimes(1);
    expect(second.setter).toHaveBeenCalledWith(secondEvaluator);
    expect(second.current).toBe(secondEvaluator);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });

    expect(
      await installFeatureFlagExpressRouteGateEvaluator({
        routeGates: second.module,
      })
    ).toBe(secondEvaluator);
    expect(second.setter).toHaveBeenCalledTimes(1);

    const forced = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: second.module,
      force: true,
    });
    expect(forced).not.toBe(secondEvaluator);
    expect(second.setter).toHaveBeenCalledTimes(2);
    expect(second.current).toBe(forced);
    expect(first.current).toBe(firstEvaluator);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });
  });

  it("preserves external evaluators per injected module and reports the newly active module status", async () => {
    const withGetter = injectedRouteGates(true);
    const setterOnly = injectedRouteGates(false);
    cleanups.push(() => withGetter.clear(), () => setterOnly.clear());

    const installed = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: withGetter.module,
    });
    const external = () => true;
    withGetter.set(external);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "external",
      evaluator: "external",
    });

    const swapped = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: setterOnly.module,
    });
    expect(swapped).not.toBe(installed);
    expect(swapped).not.toBe(external);
    expect(setterOnly.current).toBe(swapped);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });

    expect(
      await installFeatureFlagExpressRouteGateEvaluator({
        routeGates: withGetter.module,
      })
    ).toBe(external);
    expect(withGetter.setter).toHaveBeenCalledTimes(1);
    expect(setterOnly.setter).toHaveBeenCalledTimes(1);
  });

  it("reports external status when switching to a module that already carries an external evaluator", async () => {
    await installFeatureFlagExpressRouteGateEvaluator();
    expect(getFeatureFlagExpressStatus().routeGate.source).toBe("default");

    const withExternal = injectedRouteGates(true);
    cleanups.push(() => withExternal.clear());
    const external = () => true;
    withExternal.set(external);

    const result = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: withExternal.module,
    });

    expect(result).toBe(external);
    expect(withExternal.setter).not.toHaveBeenCalled();
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "external",
      evaluator: "external",
    });
  });

  it("reports custom status when switching back to an explicitly installed module idempotently", async () => {
    const explicitModule = injectedRouteGates(true);
    const otherModule = injectedRouteGates(false);
    cleanups.push(() => explicitModule.clear(), () => otherModule.clear());

    const explicitEvaluator = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: explicitModule.module,
      client: { getBooleanValue: () => true },
    });
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "explicit",
      evaluator: "custom",
    });

    await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: otherModule.module,
    });
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "default",
      evaluator: "feature-flag-runtime",
    });

    const returned = await installFeatureFlagExpressRouteGateEvaluator({
      routeGates: explicitModule.module,
    });
    expect(returned).toBe(explicitEvaluator);
    expect(getFeatureFlagExpressStatus().routeGate).toEqual({
      framework: "express",
      installed: true,
      source: "explicit",
      evaluator: "custom",
    });
  });
});
