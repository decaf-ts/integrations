import { jest } from "@jest/globals";

describe("feature-flags/express missing for-express module", () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it("rejects installation with UnsupportedError when the module cannot be resolved", async () => {
    jest.resetModules();
    jest.unstable_mockModule("@decaf-ts/for-express", () => {
      throw new Error("Cannot find package '@decaf-ts/for-express'");
    });
    const { UnsupportedError } = await import("@decaf-ts/core");
    const expressModule = await import("../../src/feature-flags/express");

    let error: unknown;
    try {
      await expressModule.installFeatureFlagExpressRouteGateEvaluator();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UnsupportedError);
    expect((error as Error).message).toContain("could not be resolved");
  });

  it("sanitizes and truncates the raw resolution error in UnsupportedError", async () => {
    jest.resetModules();
    const raw = `connect https://user:pass@registry.example.com/for-express?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`;
    jest.unstable_mockModule("@decaf-ts/for-express", () => {
      throw new Error(raw);
    });
    const { UnsupportedError } = await import("@decaf-ts/core");
    const expressModule = await import("../../src/feature-flags/express");

    let error: unknown;
    try {
      await expressModule.installFeatureFlagExpressRouteGateEvaluator();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UnsupportedError);
    const message = (error as Error).message;
    expect(message).toContain(
      'Express route-gate integration is not available: "@decaf-ts/for-express" could not be resolved. '
    );
    const marker = "could not be resolved. ";
    const detail = message.slice(
      message.indexOf(marker) + marker.length
    );
    expect(detail).toContain("//[REDACTED]@registry.example.com");
    expect(detail).toContain("token=[REDACTED]");
    expect(detail).toContain("secret=[REDACTED]");
    expect(detail).toContain("other=ok");
    expect(detail).not.toContain("user:pass");
    expect(detail).not.toContain("abc");
    expect(detail).not.toContain("xyz");
    expect(detail.length).toBeLessThanOrEqual(240);
  });
});
