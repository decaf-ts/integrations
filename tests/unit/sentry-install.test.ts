import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { Logging, MiniLogger } from "@decaf-ts/logging";
import {
  SentryLogger,
  SentryTransport,
  configureSentry,
  getSentryInstallation,
  getSentryOptions,
  getSentryRuntime,
  installSentry,
  installSentryLogger,
  installSentryTransport,
  resetSentryInstallation,
  resetSentryOptions,
  resetSentryRuntime,
  resetSentryState,
  setSentryRuntime,
} from "../../src/sentry";
import {
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";

describe("Sentry installation idempotency and transport dedupe", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("installs factory mode once and reports alreadyInstalled for same or other modes", () => {
    const mock = createMockSentryRuntime();
    const consoleInfo = jest.spyOn(console, "log").mockImplementation();

    const first = installSentry({ mode: "factory", runtime: mock.runtime });
    expect(first).toEqual({ mode: "factory", alreadyInstalled: false });
    expect(getSentryInstallation()).toEqual(first);
    expect(getSentryRuntime()).toBe(mock.runtime);

    const logger = Logging.for("FactoryInstall", { level: "silly" });
    expect(logger).toBeInstanceOf(SentryLogger);
    logger.info("first");
    expect(mock.logger.info).toHaveBeenCalledTimes(1);

    const second = installSentry({
      mode: "transport",
      runtime: mock.runtime,
    });
    expect(second).toEqual({
      mode: "factory",
      alreadyInstalled: true,
      transport: undefined,
    });
    expect(Logging.getConfig().transports).toEqual([]);

    logger.info("second");
    expect(mock.logger.info).toHaveBeenCalledTimes(2);
    consoleInfo.mockRestore();
  });

  it("installs transport mode once, keeps one transport and handles the helper installers", () => {
    const mock = createMockSentryRuntime();
    const consoleError = jest.spyOn(console, "error").mockImplementation();

    const first = installSentry({
      mode: "transport",
      runtime: mock.runtime,
    });
    expect(first.mode).toBe("transport");
    expect(first.alreadyInstalled).toBe(false);
    expect(first.transport).toBeInstanceOf(SentryTransport);
    expect(first.transport?.id).toBe("decaf-sentry");
    expect(Logging.getConfig().transports).toEqual([first.transport]);

    const logger = Logging.for("TransportInstall", { level: "silly" });
    logger.error("first failure", new Error("one"));
    expect(mock.captureException).toHaveBeenCalledTimes(1);

    const second = installSentry({
      mode: "factory",
      runtime: mock.runtime,
    });
    expect(second).toEqual({
      mode: "transport",
      alreadyInstalled: true,
      transport: first.transport,
    });
    expect(Logging.getConfig().transports).toHaveLength(1);

    logger.error("second failure", new Error("two"));
    expect(mock.captureException).toHaveBeenCalledTimes(2);

    resetSentryInstallation();
    expect(getSentryInstallation()).toBeUndefined();
    expect(Logging.getConfig().transports).toEqual([]);

    const factory = installSentryLogger({ runtime: mock.runtime });
    expect(factory).toEqual({ mode: "factory", alreadyInstalled: false });
    resetSentryInstallation();

    const transport = installSentryTransport({ runtime: mock.runtime });
    expect(transport.mode).toBe("transport");
    expect(transport.alreadyInstalled).toBe(false);
    resetSentryInstallation();

    resetSentryOptions();
    resetSentryRuntime();
    expect(getSentryOptions()).toEqual({});
    expect(getSentryRuntime()).toBeUndefined();
    consoleError.mockRestore();
  });

  it("dedupes duplicate SentryTransport registrations by instance and default id", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const consoleError = jest.spyOn(console, "error").mockImplementation();
    const error = new Error("boom");

    const shared = new SentryTransport();
    new MiniLogger("Shared", {
      level: "silly",
      meta: true,
      transports: [shared, shared],
    }).error("shared failure", error);
    expect(mock.captureException).toHaveBeenCalledTimes(1);

    new MiniLogger("SameId", {
      level: "silly",
      meta: true,
      transports: [new SentryTransport(), new SentryTransport()],
    }).error("same id failure", error);
    expect(mock.captureException).toHaveBeenCalledTimes(2);

    new MiniLogger("InfoOnly", {
      level: "silly",
      meta: true,
      transports: [new SentryTransport(), new SentryTransport()],
    }).error("another error", error);
    expect(mock.captureException).toHaveBeenCalledTimes(3);

    consoleError.mockRestore();
  });

  it("flushes the mocked Sentry runtime from SentryLogger and SentryTransport", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);

    const logger = new SentryLogger("Flush");
    await logger.flush();
    expect(mock.flush).toHaveBeenCalledTimes(1);
    expect(mock.flush).toHaveBeenCalledWith(2000);

    await new Promise<void>((resolve) => {
      logger.flush(() => resolve());
    });
    expect(mock.flush).toHaveBeenCalledTimes(2);

    const transport = new SentryTransport();
    await transport.flush();
    expect(mock.flush).toHaveBeenCalledTimes(3);
    await transport.close();
    expect(mock.flush).toHaveBeenCalledTimes(4);

    const mini = new MiniLogger("MiniFlush", {
      transports: [new SentryTransport()],
    });
    await mini.flush();
    expect(mock.flush).toHaveBeenCalledTimes(5);
    mini.close();
    expect(mock.flush).toHaveBeenCalledTimes(6);
  });

  it("resets options, runtime and installation together", () => {
    const mock = createMockSentryRuntime();
    configureSentry({ replacement: "CUSTOM", runtime: mock.runtime });
    setSentryRuntime(mock.runtime);
    installSentry({ mode: "factory", runtime: mock.runtime });
    expect(getSentryInstallation()).toBeDefined();

    resetSentryState();
    expect(getSentryInstallation()).toBeUndefined();
    expect(getSentryOptions()).toEqual({});
    expect(getSentryRuntime()).toBeUndefined();
  });
});
