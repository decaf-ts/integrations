import "reflect-metadata";
import { Writable } from "node:stream";
import { Logger as NestLogger, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  DefaultLoggingConfig,
  LogLevel,
  Logging,
  LoggingConfig,
  LoggingMode,
} from "@decaf-ts/logging";
import { PinoLogger } from "@decaf-ts/logging/pino";
import { NestBootstraper } from "@decaf-ts/for-nest";
import { toNestLoggerService } from "../../src/nest/pino";

class MemoryStream extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(
      typeof chunk === "string" ? chunk : chunk.toString("utf8")
    );
    callback();
  }

  lines(): string[] {
    return this.chunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0);
  }
}

@Module({})
class LoggingAppModule {}

const baseConfig = (): Partial<LoggingConfig> => ({
  ...DefaultLoggingConfig,
  env: "test",
  level: LogLevel.info,
  style: false,
  timestamp: false,
  logLevel: true,
  context: true,
  meta: true,
  separator: "-",
  contextSeparator: ".",
  pattern: "{level} [{timestamp}] {app} {context} {separator} {message} {stack}",
  format: LoggingMode.JSON,
  correlationId: undefined,
  filters: [],
});

const configure = (overrides: Partial<LoggingConfig> = {}) =>
  Logging.setConfig({ ...baseConfig(), ...overrides } as LoggingConfig);

describe("Nest logging wiring (P2-1/P2-2)", () => {
  const pinoOptions: LoggingConfig["pinoOptions"] = {
    redact: ["password"],
    serializers: {
      userId: (value: string) => `user:${value}`,
    },
    base: { service: "for-nest-test" },
  };

  let sink: MemoryStream;
  let pinoLogger: PinoLogger;
  let pinoRef: unknown;
  let app: Awaited<ReturnType<typeof NestFactory.create>>;

  const entries = (): Record<string, any>[] =>
    sink.lines().map((line) => JSON.parse(line));

  const flush = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      pinoLogger.flush((err) => (err ? reject(err) : resolve()));
    });

  beforeAll(async () => {
    configure({ pinoOptions });
    sink = new MemoryStream();
    pinoLogger = new PinoLogger("NestRoot", { transports: [sink] });
    pinoRef = (pinoLogger as unknown as { pino: unknown }).pino;
    app = await NestFactory.create(LoggingAppModule, { logger: false });
    NestBootstraper.initialize(app).enableLogger(
      toNestLoggerService(pinoLogger)
    );
    await app.init();
    await flush();
    sink.chunks.length = 0;
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(async () => {
    await flush();
    sink.chunks.length = 0;
  });

  it("writes one valid-JSON entry per Nest call at the right level through the same pino instance", async () => {
    const nest = new NestLogger("NestCtx");

    nest.log("hello");
    nest.warn("careful");
    nest.error("failed", new Error("boom"));
    nest.debug("quiet");
    nest.verbose("verbose-quiet");

    await flush();

    const ours = entries().filter(
      (entry) => entry.context === "NestRoot.NestCtx"
    );
    expect(ours.map((entry) => entry.msg)).toEqual([
      "hello",
      "careful",
      "failed",
    ]);
    expect(ours.map((entry) => entry.level)).toEqual([50, 60, 70]);
    ours.forEach((entry) => expect(entry.context).toBe("NestRoot.NestCtx"));

    const failed = ours.find((entry) => entry.msg === "failed");
    expect(failed?.err).toMatchObject({ type: "Error", message: "boom" });
    expect(typeof failed?.err.stack).toBe("string");

    const adapter = (NestBootstraper as any)._logger;
    expect(adapter.logger).toBe(pinoLogger);
    expect((pinoLogger as unknown as { pino: unknown }).pino).toBe(pinoRef);
  });

  it("accounts for the Nest startup log without losing or duplicating calls", async () => {
    const nest = new NestLogger("StartupCtx");
    nest.log("only-call");
    await flush();

    const all = entries();
    const ours = all.filter((entry) => entry.msg === "only-call");
    expect(ours).toHaveLength(1);
    expect(ours[0].context).toBe("NestRoot.StartupCtx");
    expect(all.length).toBeGreaterThanOrEqual(ours.length);
  });

  it("applies typed pinoOptions redaction and serializers through the Nest wiring", async () => {
    const nest = new NestLogger("OptionsCtx");
    nest.log("redacted", { password: "secret", userId: "u1" });
    await flush();

    const entry = entries().find((item) => item.msg === "redacted");
    expect(entry).toBeDefined();
    expect(entry?.password).toBe("[Redacted]");
    expect(entry?.userId).toBe("user:u1");
    expect(entry?.service).toBe("for-nest-test");
    expect(entry?.context).toBe("NestRoot.OptionsCtx");
  });

  it("does not drop the message for the public log(message, context) shape", async () => {
    (pinoLogger as unknown as { log: (m: string, c: string) => void }).log(
      "direct-message",
      "DirectCtx"
    );
    await flush();

    const entry = entries().find((item) => item.msg === "direct-message");
    expect(entry).toBeDefined();
    expect(entry?.context).toBe("NestRoot.DirectCtx");
    expect((pinoLogger as unknown as { pino: unknown }).pino).toBe(pinoRef);
  });
});
