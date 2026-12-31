import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";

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

describe("Sentry lazy runtime load retry and reset", () => {
  beforeEach(async () => {
    const runtime = await import("../../src/sentry/runtime");
    runtime.resetSentryRuntime();
    defaultReads = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const runtime = await import("../../src/sentry/runtime");
    runtime.resetSentryRuntime();
  });

  it("bounds retry after load failure and retries once the interval passes", async () => {
    const runtime = await import("../../src/sentry/runtime");
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    const first = await runtime.loadSentryRuntime();
    expect(first).toBeUndefined();
    expect(defaultReads).toBe(1);

    now += 10_000;
    const second = await runtime.loadSentryRuntime();
    expect(second).toBeUndefined();
    expect(defaultReads).toBe(1);

    now += 30_000;
    const third = await runtime.loadSentryRuntime();
    expect(third).toBe(loadedMockRuntime);
    expect(defaultReads).toBe(2);
    expect(runtime.getSentryRuntime()).toBe(loadedMockRuntime);
  });

  it("clears the loaded runtime with resetSentryRuntime and reloads it", async () => {
    const runtime = await import("../../src/sentry/runtime");
    jest.spyOn(Date, "now").mockReturnValue(2_000_000);

    const loaded = await runtime.loadSentryRuntime();
    expect(loaded).toBe(loadedMockRuntime);
    expect(runtime.getSentryRuntime()).toBe(loadedMockRuntime);

    runtime.resetSentryRuntime();
    expect(runtime.getSentryRuntime()).toBeUndefined();

    const reloaded = await runtime.loadSentryRuntime();
    expect(reloaded).toBe(loadedMockRuntime);
    expect(runtime.getSentryRuntime()).toBe(loadedMockRuntime);
  });
});
