import { jest } from "@jest/globals";
import { ConsoleLogger } from "@nestjs/common";
import {
  isDecafLogger,
  NestLoggerAdapter,
  toNestLoggerService,
} from "../../src/nest/pino";

const createTarget = () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
  fatal: jest.fn(),
});

const createDecafLogger = () => {
  const root = createTarget();
  const scoped = createTarget();
  const logger = {
    ...root,
    setConfig: jest.fn(),
    for: jest.fn(() => scoped),
  };
  return { logger, root, scoped };
};

describe("NestLoggerAdapter", () => {
  it("maps Nest log calls onto decaf info with the trailing context", () => {
    const { logger, root, scoped } = createDecafLogger();
    const adapter = new NestLoggerAdapter(logger as any);

    adapter.log("hello", "NestCtx");

    expect(logger.for).toHaveBeenCalledWith("NestCtx");
    expect(scoped.info.mock.calls[0][0]).toBe("hello");
    expect(root.info).not.toHaveBeenCalled();
  });

  it("retains a real Error when Nest passes one to error()", () => {
    const { logger, scoped } = createDecafLogger();
    const adapter = new NestLoggerAdapter(logger as any);
    const error = new Error("boom");

    adapter.error("failed", error, "NestCtx");

    expect(scoped.error.mock.calls[0][0]).toBe("failed");
    expect(scoped.error.mock.calls[0][1]).toBe(error);
  });

  it("preserves a trailing stack string with the context", () => {
    const { logger, scoped } = createDecafLogger();
    const adapter = new NestLoggerAdapter(logger as any);

    adapter.error("failed", "Error: boom\n at x", "NestCtx");

    expect(logger.for).toHaveBeenCalledWith("NestCtx");
    expect(scoped.error.mock.calls[0][0]).toBe("failed");
    expect(scoped.error.mock.calls[0][1]).toEqual({
      stack: "Error: boom\n at x",
    });
  });

  it("forwards Nest object params as decaf metadata", () => {
    const { logger, scoped } = createDecafLogger();
    const adapter = new NestLoggerAdapter(logger as any);

    adapter.warn("careful", { requestId: "r1" }, "NestCtx");

    expect(scoped.warn.mock.calls[0][0]).toBe("careful");
    expect(scoped.warn.mock.calls[0][1]).toEqual({ requestId: "r1" });
  });

  it("maps every Nest level onto the matching decaf level", () => {
    const { logger, root } = createDecafLogger();
    const adapter = new NestLoggerAdapter(logger as any);

    adapter.log("a");
    adapter.error("b");
    adapter.warn("c");
    adapter.debug("d");
    adapter.verbose("e");
    adapter.fatal("f");

    expect(root.info).toHaveBeenCalled();
    expect(root.error).toHaveBeenCalled();
    expect(root.warn).toHaveBeenCalled();
    expect(root.debug).toHaveBeenCalled();
    expect(root.verbose).toHaveBeenCalled();
    expect(root.fatal).toHaveBeenCalled();
  });

  it("detects decaf loggers and reuses the exact instance", () => {
    const { logger } = createDecafLogger();
    const adapter = toNestLoggerService(logger as any) as NestLoggerAdapter;

    expect(isDecafLogger(logger)).toBe(true);
    expect(adapter).toBeInstanceOf(NestLoggerAdapter);
    expect(adapter.logger).toBe(logger);
  });

  it("returns a plain Nest LoggerService unchanged", () => {
    const nestLogger = new ConsoleLogger();
    expect(isDecafLogger(nestLogger)).toBe(false);
    expect(toNestLoggerService(nestLogger)).toBe(nestLogger);
  });
});
