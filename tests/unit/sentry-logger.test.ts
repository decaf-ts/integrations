import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { Logging } from "@decaf-ts/logging";
import {
  SentryAttributes,
  SentryLogger,
  SentryFactory,
  setSentryRuntime,
} from "../../src/sentry";
import {
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";

class CustomError extends Error {
  code = 500;

  constructor(message: string) {
    super(message);
    this.name = "CustomError";
  }
}

describe("Sentry direct logger", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("routes Logging.setFactory(SentryFactory) calls to the mocked Sentry runtime", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);

    Logging.setFactory(SentryFactory);
    const logger = Logging.for("DirectRoot", { level: "silly" });

    expect(logger).toBeInstanceOf(SentryLogger);
    logger.info("hello sentry", { userId: "u-1" });

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.info.mock.calls[0];
    expect(message).toBe("hello sentry");
    expect(attributes).toMatchObject({
      [SentryAttributes.level]: "info",
      [SentryAttributes.context]: "DirectRoot",
      userId: "u-1",
    });
  });

  it("maps all 10 decaf levels to the A5.4 Sentry severities with decaf.level", () => {
    const expectations: Array<{
      decafLevel: string;
      sentryLevel:
        | "trace"
        | "debug"
        | "info"
        | "warn"
        | "error"
        | "fatal";
      emit: (logger: SentryLogger, message: string) => void;
    }> = [
      {
        decafLevel: "benchmark",
        sentryLevel: "debug",
        emit: (l, m) => l.benchmark(m),
      },
      { decafLevel: "fatal", sentryLevel: "fatal", emit: (l, m) => l.fatal(m) },
      {
        decafLevel: "critical",
        sentryLevel: "error",
        emit: (l, m) => l.critical(m),
      },
      { decafLevel: "error", sentryLevel: "error", emit: (l, m) => l.error(m) },
      { decafLevel: "warn", sentryLevel: "warn", emit: (l, m) => l.warn(m) },
      { decafLevel: "info", sentryLevel: "info", emit: (l, m) => l.info(m) },
      {
        decafLevel: "verbose",
        sentryLevel: "debug",
        emit: (l, m) => l.verbose(m),
      },
      { decafLevel: "debug", sentryLevel: "debug", emit: (l, m) => l.debug(m) },
      { decafLevel: "trace", sentryLevel: "trace", emit: (l, m) => l.trace(m) },
      { decafLevel: "silly", sentryLevel: "trace", emit: (l, m) => l.silly(m) },
    ];
    const levels = Object.keys(
      expectations.reduce<Record<string, true>>((acc, entry) => {
        acc[entry.decafLevel] = true;
        return acc;
      }, {})
    );
    expect(levels).toHaveLength(10);

    for (const { decafLevel, sentryLevel, emit } of expectations) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const logger = new SentryLogger("Levels", {
        level: "silly",
        verbose: 0,
        meta: true,
      });
      const message = `message-${decafLevel}`;
      emit(logger, message);

      expect(mock.logger[sentryLevel]).toHaveBeenCalledTimes(1);
      const [loggedMessage, attributes] =
        mock.logger[sentryLevel].mock.calls[0];
      expect(loggedMessage).toBe(message);
      expect(attributes[SentryAttributes.level]).toBe(decafLevel);
      expect(mock.captureException).not.toHaveBeenCalled();
      for (const other of Object.keys(mock.logger)) {
        if (other !== sentryLevel) {
          expect(mock.logger[other]).not.toHaveBeenCalled();
        }
      }
    }
  });

  it("maps context, correlation, error and identity attributes", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Service", {
      level: "silly",
      meta: true,
      correlationId: "corr-1",
    });
    const methodLogger = logger.for("Method");
    const error = new CustomError("failed to persist");

    methodLogger.error("persist failed", error, {
      user: { id: "u-1", username: "alice" },
      organization: { id: "org-1" },
    });

    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.error.mock.calls[0];
    expect(message).toBe("persist failed");
    expect(attributes).toMatchObject({
      [SentryAttributes.level]: "error",
      [SentryAttributes.context]: "Service.Method",
      [SentryAttributes.correlationId]: "corr-1",
      [SentryAttributes.errorCode]: 500,
      [SentryAttributes.errorName]: "CustomError",
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.tenant]: "org-1",
    });

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("CustomError");
    expect((captured as Error).message).toBe("failed to persist");
    expect((captured as Error).stack).toBe(error.stack);
    expect((captured as CustomError).code).toBe(500);
    expect(context.level).toBe("error");
    expect(context.tags).toMatchObject({
      [SentryAttributes.context]: "Service.Method",
      [SentryAttributes.correlationId]: "corr-1",
      [SentryAttributes.errorCode]: 500,
      [SentryAttributes.errorName]: "CustomError",
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.tenant]: "org-1",
    });
    expect(context.attributes).toMatchObject(attributes);

    mock.logger.info.mockClear();
    mock.captureException.mockClear();
    methodLogger.info("tenant scalar", {
      user: "u-2",
      tenant: "tenant-2",
    });
    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    expect(mock.logger.info.mock.calls[0][1]).toMatchObject({
      [SentryAttributes.user]: "u-2",
      [SentryAttributes.tenant]: "tenant-2",
    });
  });

  it("captures a sanitized Error clone once per error record preserving name, message, stack and code", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Fidelity", {
      level: "silly",
      meta: true,
    });
    const error = new CustomError("boom");
    error.stack = "CustomError: boom\n    at original (file.ts:1:1)";

    logger.info("info record", { requestId: "r1" });
    logger.warn("warn record", { requestId: "r2" });
    logger.action("action_record", 202, { model: "User" });
    expect(mock.captureException).not.toHaveBeenCalled();

    logger.error("failed", error, { requestId: "r3" });
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [firstError] = mock.captureException.mock.calls[0];
    expect(firstError).not.toBe(error);
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).name).toBe("CustomError");
    expect((firstError as Error).message).toBe("boom");
    expect((firstError as Error).stack).toBe(
      "CustomError: boom\n    at original (file.ts:1:1)"
    );
    expect((firstError as CustomError).code).toBe(500);
    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    expect(mock.logger.error.mock.calls[0][0]).toBe("failed");

    logger.error(error);
    expect(mock.captureException).toHaveBeenCalledTimes(2);
    const [secondError] = mock.captureException.mock.calls[1];
    expect(secondError).not.toBe(error);
    expect(secondError).toBeInstanceOf(Error);
    expect((secondError as Error).name).toBe("CustomError");
    expect((secondError as Error).message).toBe("boom");
    expect((secondError as CustomError).code).toBe(500);
  });

  it("routes actions to info log and breadcrumb with action meta attributes and no capture", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Actions", {
      level: "fatal",
      meta: true,
    });

    logger.action("user_created", 201, {
      model: "User",
      operation: "create",
      id: "u-1",
      count: 2,
      password: "super-secret",
    });

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.info.mock.calls[0];
    expect(message).toBe("user_created");
    expect(attributes).toMatchObject({
      [SentryAttributes.action]: "user_created",
      [SentryAttributes.actionCode]: 201,
      model: "User",
      operation: "create",
      id: "u-1",
      count: 2,
      password: "[REDACTED]",
    });
    expect(attributes[SentryAttributes.level]).toBeUndefined();

    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
    expect(breadcrumb).toMatchObject({
      category: "decaf.action",
      level: "info",
      message: "user_created",
      data: attributes,
    });
    expect(mock.logger.fatal).not.toHaveBeenCalled();
    expect(mock.captureException).not.toHaveBeenCalled();
  });
});
