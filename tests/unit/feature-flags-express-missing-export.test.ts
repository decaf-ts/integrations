import { jest } from "@jest/globals";

describe("feature-flags/express missing for-express export", () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it("rejects installation with UnsupportedError when setRouteGateEvaluator is absent", async () => {
    jest.resetModules();
    jest.unstable_mockModule("@decaf-ts/for-express", () => ({
      getRouteGateEvaluator: () => undefined,
    }));
    const { UnsupportedError } = await import("@decaf-ts/core");
    const expressModule = await import("../../src/feature-flags/express");

    let error: unknown;
    try {
      await expressModule.installFeatureFlagExpressRouteGateEvaluator();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UnsupportedError);
    expect((error as Error).message).toContain(
      "does not expose setRouteGateEvaluator"
    );
  });
});
