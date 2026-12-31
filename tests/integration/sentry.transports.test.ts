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
  setSentryRuntime,
} from "../../src/sentry";
import {
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";
import { loadWinstonSupport } from "../helpers/sentry-winston";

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

function createWinstonSink(): { sink: any } {
  const { Transport } = loadWinstonSupport();
  class WinstonSink extends Transport {
    messages: Record<string, any>[] = [];

    constructor() {
      super();
      this.level = "silly";
    }

    override log(info: Record<string, any>, callback: () => void): void {
      this.messages.push(info);
      callback();
    }
  }
  return { sink: new WinstonSink() };
}

class CustomError extends Error {
  code = 503;

  constructor(message: string) {
    super(message);
    this.name = "CustomError";
  }
}

function baseConf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    level: "silly",
    meta: true,
    timestamp: false,
    format: LoggingMode.JSON,
    filters: undefined,
    ...overrides,
  };
}

describe("Sentry real Error fidelity across logger modes (integration)", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("passes a sanitized Error clone preserving name, message, stack and code to captureException from Direct, MiniLogger, Pino and Winston transports", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const error = new CustomError("boom");
    error.stack = "CustomError: boom\n    at persisted (repo.ts:42:9)";
    const consoleError = jest.spyOn(console, "error").mockImplementation();

    const direct = new SentryLogger("Direct", baseConf());
    direct.error("direct failed", error, { requestId: "r-direct" });

    const mini = new MiniLogger("Mini", {
      ...baseConf(),
      transports: [new SentryTransport()],
    });
    mini.error("mini failed", error, { requestId: "r-mini" });

    const pinoSink = new PinoSink();
    const pino = new PinoLogger("Pino", {
      ...baseConf(),
      transports: [new SentryTransport(), pinoSink],
    });
    pino.error("pino failed", error, { requestId: "r-pino" });

    const { sink: winstonSink } = createWinstonSink();
    const { WinstonLogger } = loadWinstonSupport();
    const winston = new WinstonLogger("Winston", {
      ...baseConf(),
      transports: [new SentryTransport(), winstonSink],
    });
    winston.error("winston failed", error, { requestId: "r-winston" });

    expect(mock.captureException).toHaveBeenCalledTimes(4);
    for (let index = 0; index < 4; index += 1) {
      const captured = mock.captureException.mock.calls[index][0];
      expect(captured).not.toBe(error);
      expect(captured).toBeInstanceOf(Error);
      expect((captured as Error).name).toBe("CustomError");
      expect((captured as Error).message).toBe("boom");
      expect((captured as Error).stack).toBe(
        "CustomError: boom\n    at persisted (repo.ts:42:9)"
      );
      expect((captured as CustomError).code).toBe(503);
    }
    expect(mock.logger.error).toHaveBeenCalledTimes(4);
    const errorLoggerCalls = mock.logger.error.mock.calls;
    expect(errorLoggerCalls.map((call) => call[0])).toEqual([
      "direct failed",
      "mini failed",
      "pino failed",
      "winston failed",
    ]);
    for (const [, attributes] of errorLoggerCalls) {
      expect(attributes[SentryAttributes.errorName]).toBe("CustomError");
      expect(attributes[SentryAttributes.errorCode]).toBe(503);
    }

    const pinoLines = pinoSink.lines();
    expect(pinoLines).toHaveLength(1);
    const pinoParsed = JSON.parse(pinoLines[0]);
    expect(pinoParsed.msg).toBe("pino failed");
    expect(pinoParsed.errorName).toBe("CustomError");
    expect(pinoParsed.errorCode).toBe(503);
    expect(pinoParsed.err).toMatchObject({
      name: "CustomError",
      message: "boom",
    });
    expect(pinoParsed.requestId).toBe("r-pino");

    expect(winstonSink.messages).toHaveLength(1);
    const winstonMessage = winstonSink.messages[0];
    expect(winstonMessage).toMatchObject({
      level: "error",
      message: "winston failed",
      errorName: "CustomError",
      errorCode: 503,
      requestId: "r-winston",
    });
    expect(String(winstonMessage.stack)).toContain("CustomError: boom");

    consoleError.mockRestore();
  });

  it("captures none for info, warn and action records in every mode", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const consoleError = jest.spyOn(console, "error").mockImplementation();
    const consoleInfo = jest.spyOn(console, "info").mockImplementation();
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation();
    const consoleLog = jest.spyOn(console, "log").mockImplementation();

    const direct = new SentryLogger("Direct", baseConf());
    const mini = new MiniLogger("Mini", {
      ...baseConf(),
      transports: [new SentryTransport()],
    });
    const pino = new PinoLogger("Pino", {
      ...baseConf(),
      transports: [new SentryTransport(), new PinoSink()],
    });
    const { sink: winstonSink } = createWinstonSink();
    const { WinstonLogger } = loadWinstonSupport();
    const winston = new WinstonLogger("Winston", {
      ...baseConf(),
      transports: [new SentryTransport(), winstonSink],
    });

    for (const logger of [direct, mini, pino, winston] as any[]) {
      logger.info("info message", { requestId: "i" });
      logger.warn("warn message", { requestId: "w" });
      logger.action("action_event", 101, {
        model: "User",
        operation: "create",
        id: "u-1",
        count: 1,
      });
    }

    expect(mock.captureException).not.toHaveBeenCalled();
    expect(mock.logger.error).not.toHaveBeenCalled();
    expect(mock.logger.fatal).not.toHaveBeenCalled();
    expect(mock.logger.info).toHaveBeenCalledTimes(8);
    expect(mock.logger.warn).toHaveBeenCalledTimes(4);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(4);

    consoleError.mockRestore();
    consoleInfo.mockRestore();
    consoleWarn.mockRestore();
    consoleLog.mockRestore();
  });

  it("delegates Pino and Winston transport flush to the mocked Sentry runtime", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const pino = new PinoLogger("PinoFlush", {
      ...baseConf(),
      transports: [new SentryTransport(), new PinoSink()],
    });
    await pino.flush();
    expect(mock.flush).toHaveBeenCalledTimes(1);

    const { sink: winstonSink } = createWinstonSink();
    const { WinstonLogger } = loadWinstonSupport();
    const winston = new WinstonLogger("WinstonFlush", {
      ...baseConf(),
      transports: [new SentryTransport(), winstonSink],
    });
    await winston.flush();
    expect(mock.flush).toHaveBeenCalledTimes(2);
  });
});
