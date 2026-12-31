import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { Writable } from "node:stream";
import { LoggingMode, MiniLogger } from "@decaf-ts/logging";
import { PinoLogger } from "@decaf-ts/logging/pino";
import {
  SentryAttributes,
  SentryLogger,
  SentryTransport,
  processSentryRecord,
  setSentryRuntime,
} from "../../src/sentry";
import {
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";
import {
  createWinstonSink,
  loadWinstonSupport,
} from "../helpers/sentry-winston";

type Mode = "direct" | "mini" | "pino" | "winston";
const MODES: Mode[] = ["direct", "mini", "pino", "winston"];

class PinoSink extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    callback();
  }

  lines(): string[] {
    return this.chunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0);
  }
}

const LEVELS: Array<{
  decaf: string;
  sentry: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  emit: (logger: any, message: string) => void;
}> = [
  {
    decaf: "benchmark",
    sentry: "debug",
    emit: (l, m) => l.benchmark(m),
  },
  { decaf: "fatal", sentry: "fatal", emit: (l, m) => l.fatal(m) },
  { decaf: "critical", sentry: "error", emit: (l, m) => l.critical(m) },
  { decaf: "error", sentry: "error", emit: (l, m) => l.error(m) },
  { decaf: "warn", sentry: "warn", emit: (l, m) => l.warn(m) },
  { decaf: "info", sentry: "info", emit: (l, m) => l.info(m) },
  { decaf: "verbose", sentry: "debug", emit: (l, m) => l.verbose(m) },
  { decaf: "debug", sentry: "debug", emit: (l, m) => l.debug(m) },
  { decaf: "trace", sentry: "trace", emit: (l, m) => l.trace(m) },
  { decaf: "silly", sentry: "trace", emit: (l, m) => l.silly(m) },
];

class MatrixError extends Error {
  code = 503;

  constructor(message: string) {
    super(message);
    this.name = "MatrixError";
  }
}

function baseConf(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    level: "silly",
    verbose: 0,
    meta: true,
    timestamp: false,
    format: LoggingMode.JSON,
    filters: undefined,
    ...overrides,
  };
}

function createModeLogger(
  mode: Mode,
  conf: Record<string, any> = {},
  options: {
    transports?: any[];
    format?: LoggingMode;
    timestamp?: boolean;
  } = {}
): any {
  const config = baseConf({
    ...conf,
    ...(options.format ? { format: options.format } : {}),
    ...(options.timestamp !== undefined
      ? { timestamp: options.timestamp }
      : {}),
  });
  if (mode === "direct") {
    return { logger: new SentryLogger("Direct", config) };
  }
  if (mode === "mini") {
    return {
      logger: new MiniLogger("Mini", {
        ...config,
        transports: options.transports ?? [new SentryTransport()],
      }),
    };
  }
  if (mode === "pino") {
    const sink = new PinoSink();
    return {
      logger: new PinoLogger("Pino", {
        ...config,
        transports: options.transports ?? [new SentryTransport(), sink],
      }),
      sink,
    };
  }
  const { sink, messages } = createWinstonSink();
  const { WinstonLogger } = loadWinstonSupport();
  return {
    logger: new WinstonLogger("Winston", {
      ...config,
      transports: options.transports ?? [new SentryTransport(), sink],
    }),
    sink,
    messages,
  };
}

describe("Sentry v2/v3 test matrix rows 1-12 across logger modes", () => {
  beforeEach(() => {
    resetSentryTestState();
    for (const method of [
      "log",
      "info",
      "warn",
      "error",
      "debug",
      "trace",
    ] as const) {
      jest.spyOn(console, method).mockImplementation(() => undefined);
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("row 1: maps all 10 decaf levels to Sentry severities in direct, MiniLogger, Pino and Winston", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode);
      const expectedCalls: Array<{
        decaf: string;
        sentry: string;
        message: string;
      }> = [];
      for (const { decaf, sentry, emit } of LEVELS) {
        const message = `${mode}-${decaf}`;
        emit(logger, message);
        expectedCalls.push({ decaf, sentry, message });
      }
      for (const severity of [
        "trace",
        "debug",
        "info",
        "warn",
        "error",
        "fatal",
      ] as const) {
        const expected = expectedCalls.filter(
          (entry) => entry.sentry === severity
        );
        expect(mock.logger[severity]).toHaveBeenCalledTimes(expected.length);
        expected.forEach((entry, index) => {
          const [message, attributes] =
            mock.logger[severity].mock.calls[index];
          expect(message).toBe(entry.message);
          expect(attributes[SentryAttributes.level]).toBe(entry.decaf);
        });
      }
      expect(mock.captureException).not.toHaveBeenCalled();
    }
  });

  it("row 2: filters levels below the configured threshold in every mode", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode, { level: "info" });
      for (const { emit } of LEVELS.filter((entry) =>
        ["debug", "trace", "verbose", "silly"].includes(entry.decaf)
      )) {
        emit(logger, "hidden");
      }
      expect(mock.logger.debug).not.toHaveBeenCalled();
      expect(mock.logger.trace).not.toHaveBeenCalled();
      expect(mock.captureException).not.toHaveBeenCalled();

      logger.info("visible");
      expect(mock.logger.info).toHaveBeenCalledTimes(1);
      expect(mock.logger.info.mock.calls[0][0]).toBe("visible");
      expect(mock.logger.info.mock.calls[0][1][SentryAttributes.level]).toBe(
        "info"
      );
    }
  });

  it("row 3: maps actions to info log/breadcrumb with attributes and bypasses threshold in every mode", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode, { level: "fatal" });
      logger.action("user_created", 201, {
        model: "User",
        operation: "create",
        id: "u-1",
        count: 2,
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
      });
      expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
      expect(mock.addBreadcrumb.mock.calls[0][0]).toMatchObject({
        category: "decaf.action",
        level: "info",
        message: "user_created",
        data: attributes,
      });
      expect(mock.captureException).not.toHaveBeenCalled();
      expect(mock.logger.fatal).not.toHaveBeenCalled();
      expect(mock.logger.error).not.toHaveBeenCalled();
    }
  });

  it("row 4: preserves structured fields, strips reserved keys and sanitizes meta in every mode", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode, {
        correlationId: "cid-1",
      });
      const child = logger.for("Method");
      child.info("structured message", {
        userId: "u-1",
        token: "raw-token",
        password: "raw-password",
        level: "spoofed",
        err: { name: "Fake", message: "x", stack: "y" },
      });
      expect(mock.logger.info).toHaveBeenCalledTimes(1);
      const [message, attributes] = mock.logger.info.mock.calls[0];
      expect(message).toBe("structured message");
      const contextName =
        mode.charAt(0).toUpperCase() + mode.slice(1);
      expect(attributes).toMatchObject({
        [SentryAttributes.level]: "info",
        [SentryAttributes.context]: `${contextName}.Method`,
        [SentryAttributes.correlationId]: "cid-1",
        userId: "u-1",
        token: "[REDACTED]",
        password: "[REDACTED]",
      });
      for (const reserved of ["level", "err", "message"]) {
        expect(attributes).not.toHaveProperty(reserved);
      }
      expect(JSON.stringify(attributes)).not.toContain("raw-");
      expect(mock.captureException).not.toHaveBeenCalled();
    }
  });

  it("row 5 (v3): captures a sanitized Error clone in every mode and reconstructs only explicit serialized fields", () => {
    const sharedError = new MatrixError("boom");
    sharedError.stack = "MatrixError: boom\n    at matrix (matrix.ts:5:1)";
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode);
      logger.error("failed", sharedError, { requestId: "r1" });
      expect(mock.captureException).toHaveBeenCalledTimes(1);
      const [captured, context] = mock.captureException.mock.calls[0];
      expect(captured).not.toBe(sharedError);
      expect(captured).toBeInstanceOf(Error);
      expect((captured as Error).name).toBe("MatrixError");
      expect((captured as Error).message).toBe("boom");
      expect((captured as Error).stack).toBe(sharedError.stack);
      expect((captured as MatrixError).code).toBe(503);
      expect(context.attributes[SentryAttributes.errorName]).toBe(
        "MatrixError"
      );
      expect(context.attributes[SentryAttributes.errorCode]).toBe(503);
    }

    const serializedMock = createMockSentryRuntime();
    setSentryRuntime(serializedMock.runtime);
    processSentryRecord(
      {
        level: "error",
        message: "remote failed",
        filteredMessage: "remote failed",
        context: ["Remote"],
        meta: {
          err: {
            name: "RemoteError",
            message: "bad gateway",
            stack: "RemoteError: bad gateway\n    at remote.ts:1",
          },
        },
        config: { redaction: { enabled: false } },
      } as any,
      {},
      serializedMock.runtime
    );
    expect(serializedMock.captureException).toHaveBeenCalledTimes(1);
    const [reconstructed, context] =
      serializedMock.captureException.mock.calls[0];
    expect((reconstructed as Error).name).toBe("RemoteError");
    expect((reconstructed as Error).message).toBe("bad gateway");
    expect((reconstructed as Error).stack).toBe(
      "RemoteError: bad gateway\n    at remote.ts:1"
    );
    expect(context.attributes[SentryAttributes.reconstructed]).toBe(true);
    expect(context.tags[SentryAttributes.reconstructed]).toBe(true);

    processSentryRecord(
      {
        level: "error",
        message: "",
        filteredMessage: "Error: fabricated formatted text",
        context: ["Remote"],
        errorName: "PartialError",
        errorCode: 9,
        stack: " | partial - Stack trace:\nPartialError: partial",
        meta: { err: { name: "PartialError", message: "missing stack" } },
        config: { redaction: { enabled: false } },
      } as any,
      {},
      serializedMock.runtime
    );
    expect(serializedMock.captureException).toHaveBeenCalledTimes(1);
    expect(
      serializedMock.logger.error.mock.calls.at(-1)?.[1]
    ).toMatchObject({
      [SentryAttributes.errorName]: "PartialError",
      [SentryAttributes.errorCode]: 9,
      [SentryAttributes.stack]:
        " | partial - Stack trace:\nPartialError: partial",
    });
  });

  it("row 6 (v3): captures once per error record in every mode, none for info/warn/actions and dedupes duplicate transports", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      let logger: any;
      if (mode === "direct") {
        logger = new SentryLogger("Direct", baseConf());
      } else if (mode === "mini") {
        logger = new MiniLogger("Mini", {
          ...baseConf(),
          transports: [new SentryTransport(), new SentryTransport()],
        });
      } else if (mode === "pino") {
        logger = new PinoLogger("Pino", {
          ...baseConf(),
          transports: [
            new SentryTransport(),
            new SentryTransport(),
            new PinoSink(),
          ],
        });
      } else {
        const { sink } = createWinstonSink();
        const { WinstonLogger } = loadWinstonSupport();
        logger = new WinstonLogger("Winston", {
          ...baseConf(),
          transports: [
            new SentryTransport(),
            new SentryTransport(),
            sink,
          ],
        });
      }
      const error = new Error("boom");
      logger.info("info record");
      logger.warn("warn record");
      logger.action("action_record", 1, { model: "User" });
      expect(mock.captureException).not.toHaveBeenCalled();

      logger.error("error record", error);
      expect(mock.captureException).toHaveBeenCalledTimes(1);
      const [firstCaptured] = mock.captureException.mock.calls[0];
      expect(firstCaptured).not.toBe(error);
      expect(firstCaptured).toBeInstanceOf(Error);
      expect((firstCaptured as Error).message).toBe("boom");
      expect((firstCaptured as Error).stack).toBe(error.stack);

      logger.error("second error record", error);
      expect(mock.captureException).toHaveBeenCalledTimes(2);
      const [secondCaptured] = mock.captureException.mock.calls[1];
      expect(secondCaptured).not.toBe(error);
      expect(secondCaptured).toBeInstanceOf(Error);
      expect(mock.logger.error).toHaveBeenCalledTimes(2);
    }
  });

  it("row 7: keeps MiniLogger JSON, Pino default timestamp JSON and Winston JSON valid, with raw fallback", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);

    const mini = new MiniLogger("MiniJson", {
      ...baseConf(),
      transports: [new SentryTransport()],
    });
    mini.error("mini json error", new Error("mini boom"));
    const miniLine = (console.error as jest.Mock).mock.calls.at(-1)?.[0];
    const miniParsed = JSON.parse(String(miniLine));
    expect(miniParsed.message).toBe("mini json error");
    expect(miniParsed.errorName).toBe("Error");

    const pinoSink = new PinoSink();
    const pino = new PinoLogger("PinoJson", {
      ...baseConf({ timestamp: true }),
      transports: [new SentryTransport(), pinoSink],
    });
    pino.info("pino json message", { userId: "u-1" });
    expect(pinoSink.lines()).toHaveLength(1);
    const pinoParsed = JSON.parse(pinoSink.lines()[0]);
    expect(pinoParsed.msg).toBe("pino json message");
    expect(typeof pinoParsed.time).toBe("string");
    expect(pinoParsed.userId).toBe("u-1");

    const { sink: winstonSink, messages } = createWinstonSink();
    const { WinstonLogger } = loadWinstonSupport();
    const winston = new WinstonLogger("WinstonJson", {
      ...baseConf(),
      transports: [new SentryTransport(), winstonSink],
    });
    winston.info("winston json message", { userId: "u-2" });
    expect(messages).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(messages[0]))).toMatchObject({
      level: "info",
      message: "winston json message",
      userId: "u-2",
    });

    const pinoRawSink = new PinoSink();
    const pinoRaw = new PinoLogger("PinoRaw", {
      ...baseConf({ format: LoggingMode.RAW }),
      transports: [new SentryTransport(), pinoRawSink],
    });
    pinoRaw.info("pino raw line");
    expect(pinoRawSink.lines()[0]).toContain("pino raw line");

    const { sink: winstonRawSink, messages: rawMessages } =
      createWinstonSink();
    const winstonRaw = new WinstonLogger("WinstonRaw", {
      ...baseConf({ format: LoggingMode.RAW }),
      transports: [new SentryTransport(), winstonRawSink],
    });
    winstonRaw.info("winston raw line");
    expect(String(rawMessages[0].message)).toContain("winston raw line");

    const miniRaw = new MiniLogger("MiniRaw", {
      ...baseConf({ format: LoggingMode.RAW }),
      transports: [new SentryTransport()],
    });
    miniRaw.info("mini raw line");
    expect(String((console.log as jest.Mock).mock.calls.at(-1)?.[0] ?? "")).toContain(
      "mini raw line"
    );
    expect(mock.logger.info).toHaveBeenCalled();
  });

  it("row 8: isolates Sentry and broken transports and guards re-entrancy", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);

    const noTransport = new MiniLogger("NoTransport", baseConf());
    noTransport.info("console only");
    expect(mock.logger.info).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalled();

    const healthy = { log: jest.fn() };
    const broken = {
      log() {
        throw new Error("broken transport");
      },
    };
    const logger = new MiniLogger("Isolation", {
      ...baseConf(),
      transports: [broken, new SentryTransport(), healthy],
    });
    expect(() => logger.error("still here", new Error("boom"))).not.toThrow();
    expect(healthy.log).toHaveBeenCalledTimes(1);
    expect(mock.captureException).toHaveBeenCalledTimes(1);

    const throwingMock = createMockSentryRuntime();
    throwingMock.logger.info.mockImplementation(() => {
      throw new Error("logger failed");
    });
    throwingMock.captureException.mockImplementation(() => {
      throw new Error("capture failed");
    });
    throwingMock.addBreadcrumb.mockImplementation(() => {
      throw new Error("breadcrumb failed");
    });
    setSentryRuntime(throwingMock.runtime);
    const healthyAfterSentry = { log: jest.fn() };
    const resilient = new MiniLogger("Resilient", {
      ...baseConf(),
      transports: [new SentryTransport(), healthyAfterSentry],
    });
    expect(() => resilient.error("resilient", new Error("boom"))).not.toThrow();
    expect(healthyAfterSentry.log).toHaveBeenCalledTimes(1);

    let reentrantCalls = 0;
    const holder: { logger?: MiniLogger } = {};
    const reentrant = {
      log() {
        reentrantCalls += 1;
        if (reentrantCalls < 10) holder.logger?.info("again");
      },
    };
    const reentrantLogger = new MiniLogger("Reentrant", {
      ...baseConf(),
      transports: [reentrant],
    });
    holder.logger = reentrantLogger;
    expect(() => reentrantLogger.info("first")).not.toThrow();
    expect(reentrantCalls).toBe(1);
  });

  it("row 8: Pino destination write throw is isolated from the logger call", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    let destinationCalls = 0;
    const throwingDestination = {
      write() {
        destinationCalls += 1;
        throw new Error("destination failed");
      },
    };
    const healthySink = new PinoSink();
    const pino = new PinoLogger("PinoDestinationThrow", {
      ...baseConf(),
      transports: [new SentryTransport(), throwingDestination, healthySink],
    });
    expect(() =>
      pino.error("pino destination error", new Error("boom"))
    ).not.toThrow();
    expect(destinationCalls).toBe(1);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    expect(mock.logger.error.mock.calls[0][0]).toBe("pino destination error");
    expect(healthySink.lines()).toHaveLength(1);
    expect(JSON.parse(healthySink.lines()[0]).msg).toBe(
      "pino destination error"
    );
  });

  it("row 8: Winston native transport throw is isolated from the logger call", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { Transport, WinstonLogger } = loadWinstonSupport();
    let transportCalls = 0;
    class ThrowingTransport extends Transport {
      constructor() {
        super();
        this.level = "silly";
      }

      log(_info: Record<string, any>, _callback: () => void) {
        transportCalls += 1;
        throw new Error("winston transport failed");
      }
    }
    const { sink: healthySink, messages } = createWinstonSink();
    const winston = new WinstonLogger("WinstonTransportThrow", {
      ...baseConf(),
      transports: [new SentryTransport(), new ThrowingTransport(), healthySink],
    });
    expect(() => winston.info("winston transport error")).not.toThrow();
    expect(transportCalls).toBe(1);
    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    expect(mock.logger.info.mock.calls[0][0]).toBe("winston transport error");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      level: "info",
      message: "winston transport error",
    });
  });

  it("row 9: flushes and closes through the mocked Sentry runtime in every mode", async () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode);
      await logger.flush();
      expect(mock.flush).toHaveBeenCalledTimes(1);
      logger.close();
      expect(mock.flush).toHaveBeenCalledTimes(2);
    }
  });

  it("row 10: child loggers and setConfig do not duplicate Sentry calls", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode);
      const error = new Error("boom");
      const child = logger.for("child");
      child.error("child failure", error);
      expect(mock.captureException).toHaveBeenCalledTimes(1);
      logger.setConfig({ meta: true });
      logger.error("parent failure", error);
      expect(mock.captureException).toHaveBeenCalledTimes(2);
      expect(mock.logger.error).toHaveBeenCalledTimes(2);
    }
  });

  it("row 11 (v3): redacts secrets in Sentry attrs and capture context in every mode", () => {
    for (const mode of MODES) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const { logger } = createModeLogger(mode);
      const error = new Error("failed");
      logger.error("secret failure", error, {
        password: "raw-password",
        token: "raw-token",
        nested: { authorization: "Bearer raw.jwt.token" },
        userId: "u-1",
      });
      expect(mock.captureException).toHaveBeenCalledTimes(1);
      const [, context] = mock.captureException.mock.calls[0];
      const attributes = mock.logger.error.mock.calls[0][1];
      expect(attributes.password).toBe("[REDACTED]");
      expect(attributes.token).toBe("[REDACTED]");
      expect(attributes.nested.authorization).toBe("[REDACTED]");
      expect(attributes.userId).toBe("u-1");
      const payload = JSON.stringify({
        attributes,
        tags: context.tags,
        extra: context.extra,
        contexts: context.contexts,
      });
      expect(payload).not.toContain("raw-password");
      expect(payload).not.toContain("raw-token");
      expect(payload).not.toContain("raw.jwt.token");
    }
  });

  it("row 12: uses only the mocked runtime with no network calls", () => {
    const fetchMock = jest.fn(async () => {
      throw new Error("network must not be called");
    });
    const originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = fetchMock;
    try {
      for (const mode of MODES) {
        const mock = createMockSentryRuntime();
        setSentryRuntime(mock.runtime);
        const { logger } = createModeLogger(mode);
        logger.error("offline error", new MatrixError("offline"));
        expect(mock.captureException).toHaveBeenCalledTimes(1);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (originalFetch === undefined) {
        delete (globalThis as any).fetch;
      } else {
        (globalThis as any).fetch = originalFetch;
      }
    }
  });
});
