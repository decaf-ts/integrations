import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { resetSentryState } from "../../src/sentry";
import {
  DecafSentryErrorHandler,
  loadSentryAngularRuntime,
  resetDecafSentryAngularState,
  setSentryAngularRuntime,
} from "../../src/sentry/angular";
import { createMockSentryAngularRuntime } from "../helpers/sentry-angular";

let angularImportAttempts = 0;
let browserImportAttempts = 0;

jest.unstable_mockModule(
  "@sentry/angular",
  () => {
    angularImportAttempts += 1;
    return {};
  },
  { virtual: true }
);

jest.unstable_mockModule(
  "@sentry/browser",
  () => {
    browserImportAttempts += 1;
    return {};
  },
  { virtual: true }
);

describe("Sentry Angular lazy runtime", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("treats empty optional peer modules as missing and clears pending error captures", async () => {
    const handler = new DecafSentryErrorHandler();
    const first = new Error("before peer availability");

    expect(() => handler.handleError(first)).not.toThrow();
    expect(await loadSentryAngularRuntime()).toBeUndefined();
    expect(angularImportAttempts).toBe(1);
    expect(browserImportAttempts).toBe(1);

    const mock = createMockSentryAngularRuntime();
    setSentryAngularRuntime(mock.runtime);
    expect(mock.captureException).not.toHaveBeenCalled();

    const second = new Error("after runtime injection");
    handler.handleError(second);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(second);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("after runtime injection");
  });
});
