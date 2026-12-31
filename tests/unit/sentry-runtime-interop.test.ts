import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";

let runtimeReady = false;
let captureReads = 0;
const captureException = jest.fn();
const interopDefault = {
  get captureException() {
    captureReads += 1;
    return runtimeReady ? captureException : undefined;
  },
};

jest.unstable_mockModule(
  "@sentry/node",
  () => ({
    default: interopDefault,
  }),
  { virtual: true }
);

describe("Sentry lazy runtime interop-mismatch retry", () => {
  beforeEach(async () => {
    const runtime = await import("../../src/sentry/runtime");
    runtime.resetSentryRuntime();
    runtimeReady = false;
    captureReads = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const runtime = await import("../../src/sentry/runtime");
    runtime.resetSentryRuntime();
  });

  it("records failure and clears loadPromise after an interop mismatch so retry works", async () => {
    const runtime = await import("../../src/sentry/runtime");
    let now = 5_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    const first = await runtime.loadSentryRuntime();
    expect(first).toBeUndefined();
    expect(captureReads).toBe(1);
    expect(runtime.getSentryRuntime()).toBeUndefined();

    runtimeReady = true;
    now += 10_000;
    const second = await runtime.loadSentryRuntime();
    expect(second).toBeUndefined();
    expect(captureReads).toBe(1);

    now += 30_000;
    const third = await runtime.loadSentryRuntime();
    expect(third).toBe(interopDefault);
    expect(captureReads).toBe(2);
    expect(runtime.getSentryRuntime()).toBe(interopDefault);
  });

  it("resetSentryRuntime clears the interop failure gate for an immediate retry", async () => {
    const runtime = await import("../../src/sentry/runtime");
    jest.spyOn(Date, "now").mockReturnValue(6_000_000);

    expect(await runtime.loadSentryRuntime()).toBeUndefined();
    expect(captureReads).toBe(1);

    runtimeReady = true;
    expect(await runtime.loadSentryRuntime()).toBeUndefined();
    expect(captureReads).toBe(1);

    runtime.resetSentryRuntime();
    const loaded = await runtime.loadSentryRuntime();
    expect(loaded).toBe(interopDefault);
    expect(captureReads).toBe(2);
    expect(runtime.getSentryRuntime()).toBe(interopDefault);
  });
});
