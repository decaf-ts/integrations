import { describe, expect, jest, it } from "@jest/globals";

let defaultReads = 0;
const loadedMockRuntime = {
  captureException: jest.fn(),
  addBreadcrumb: jest.fn(),
  logger: { info: jest.fn() },
};

jest.unstable_mockModule(
  "@sentry/node",
  () => ({
    get default() {
      defaultReads += 1;
      if (defaultReads === 1) {
        throw new Error("simulated @sentry/node load failure");
      }
      return loadedMockRuntime;
    },
  }),
  { virtual: true }
);

describe("Sentry lazy runtime reset after load failure", () => {
  it("resetSentryRuntime clears the failure gate for an immediate retry", async () => {
    const runtime = await import("../../src/sentry/runtime");
    runtime.resetSentryRuntime();
    defaultReads = 0;
    jest.spyOn(Date, "now").mockReturnValue(3_000_000);

    expect(await runtime.loadSentryRuntime()).toBeUndefined();
    expect(defaultReads).toBe(1);
    expect(await runtime.loadSentryRuntime()).toBeUndefined();
    expect(defaultReads).toBe(1);

    runtime.resetSentryRuntime();
    const loaded = await runtime.loadSentryRuntime();
    expect(loaded).toBe(loadedMockRuntime);
    expect(defaultReads).toBe(2);

    runtime.resetSentryRuntime();
    expect(runtime.getSentryRuntime()).toBeUndefined();
  });
});
