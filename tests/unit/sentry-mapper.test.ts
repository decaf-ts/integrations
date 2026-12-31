import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { LoggingMode, MiniLogger } from "@decaf-ts/logging";
import { PinoLogger } from "@decaf-ts/logging/pino";
import {
  SentryAttributes,
  SentryLogger,
  SentryTransport,
  configureSentry,
  processSentryRecord,
  reconstructSerializedError,
  resolveSentrySanitizerOptions,
  sanitizeSentryAttributes,
  sanitizerOptionsOf,
  sanitizeSentryString,
  sanitizeSentryValue,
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

function baseConfig(overrides: Record<string, unknown> = {}): any {
  return {
    env: "test",
    level: "error",
    verbose: 0,
    contextSeparator: ".",
    separator: "-",
    style: false,
    timestamp: false,
    context: true,
    meta: true,
    format: "raw",
    pattern: "{level} {context} - {message}",
    redaction: { enabled: false, replacement: "[REDACTED]" },
    ...overrides,
  };
}

function record(overrides: Record<string, unknown> = {}): any {
  return {
    level: "error",
    message: "remote failed",
    filteredMessage: "remote failed",
    context: ["RemoteService"],
    meta: undefined,
    config: baseConfig(),
    ...overrides,
  };
}

function serializeCapturedError(error: any): string {
  const payload: Record<string, unknown> = {
    name: error?.name,
    message: error?.message,
    stack: error?.stack,
    code: error?.code,
  };
  for (const key of Object.keys(error ?? {})) {
    if (!(key in payload)) {
      try {
        payload[key] = error[key];
      } catch {
        payload[key] = "[Unreadable]";
      }
    }
  }
  return JSON.stringify(payload);
}

function plantedError(): Error {
  const error = new Error("failed with password=S3cr3t!") as Error &
    Record<string, any>;
  error.name = "SecretError";
  error.code = 503;
  error.stack =
    "SecretError: failed with password=S3cr3t!\n at secret.ts:1";
  error.password = "S3cr3t!";
  error.note = "token=TOK123";
  error.jwt = "JWT.abc";
  error.nested = { authorization: "Bearer JWT.abc" };
  return error;
}

function egressLoggerConfig(): any {
  return {
    level: "silly",
    meta: true,
    timestamp: false,
    format: LoggingMode.JSON,
    filters: undefined,
    redaction: { enabled: false },
  };
}

describe("Sentry serialized error fallback", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("reconstructs only from explicit serialized name, message and stack fields", () => {
    const serialized = {
      name: "RemoteError",
      message: "bad gateway",
      stack: "RemoteError: bad gateway\n    at remote (gateway.ts:10:2)",
    };

    const fromMeta = reconstructSerializedError(
      record({ meta: { err: serialized } })
    );
    expect(fromMeta?.reconstructed).toBe(true);
    expect(fromMeta?.error).toBeInstanceOf(Error);
    expect(fromMeta?.error.name).toBe("RemoteError");
    expect(fromMeta?.error.message).toBe("bad gateway");
    expect(fromMeta?.error.stack).toBe(serialized.stack);
    expect(
      (fromMeta?.error as Error & { code?: unknown }).code
    ).toBeUndefined();

    const fromExplicitFields = reconstructSerializedError(
      record({
        message: "remote boom",
        filteredMessage: "formatted only",
        errorName: "ExplicitError",
        errorCode: 503,
        stack: " | remote boom - Stack trace:\nExplicitError: remote boom",
        meta: undefined,
      })
    );
    expect(fromExplicitFields?.error.name).toBe("ExplicitError");
    expect(fromExplicitFields?.error.message).toBe("remote boom");
    expect(fromExplicitFields?.error.stack).toBe(
      " | remote boom - Stack trace:\nExplicitError: remote boom"
    );
    expect(
      (fromExplicitFields?.error as Error & { code?: unknown }).code
    ).toBe(503);

    const live = new Error("live");
    expect(
      reconstructSerializedError(record({ error: live }))
    ).toBeUndefined();
    expect(reconstructSerializedError(record({ meta: {} }))).toBeUndefined();
    expect(
      reconstructSerializedError(
        record({ meta: { err: { name: "OnlyName" } } })
      )
    ).toBeUndefined();
    expect(
      reconstructSerializedError(
        record({ meta: { err: { name: "OnlyName", message: "no stack" } } })
      )
    ).toBeUndefined();
    expect(
      reconstructSerializedError(
        record({ meta: { err: { name: "", message: "m", stack: "s" } } })
      )
    ).toBeUndefined();
    expect(
      reconstructSerializedError(
        record({ meta: { err: { name: "E", message: "", stack: "s" } } })
      )
    ).toBeUndefined();
    expect(
      reconstructSerializedError(
        record({ meta: { err: "Error: formatted string" } })
      )
    ).toBeUndefined();
  });

  it("processes a serialized meta.err into one reconstructed capture tagged decaf.reconstructed", () => {
    const mock = createMockSentryRuntime();
    const serialized = {
      name: "RemoteError",
      message: "bad gateway",
      stack: "RemoteError: bad gateway\n    at remote (gateway.ts:10:2)",
    };
    const input = record({
      meta: { err: serialized, requestId: "req-1" },
      errorName: "RemoteError",
      errorCode: 502,
    });

    processSentryRecord(input, {}, mock.runtime);

    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    expect(mock.logger.error.mock.calls[0][0]).toBe("remote failed");
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("RemoteError");
    expect((captured as Error).message).toBe("bad gateway");
    expect((captured as Error).stack).toBe(serialized.stack);
    expect((captured as Error & { code?: unknown }).code).toBe(502);

    expect(context.attributes).toMatchObject({
      [SentryAttributes.reconstructed]: true,
      [SentryAttributes.errorName]: "RemoteError",
      [SentryAttributes.errorCode]: 502,
      requestId: "req-1",
    });
    expect(context.attributes[SentryAttributes.stack]).toBeUndefined();
    expect(context.tags[SentryAttributes.reconstructed]).toBe(true);
    expect(context.extra).not.toHaveProperty("err");
  });

  it("processes explicit record fields into one reconstructed capture", () => {
    const mock = createMockSentryRuntime();
    const stack = " | remote boom - Stack trace:\nExplicitError: remote boom";
    const input = record({
      message: "remote boom",
      filteredMessage: "remote boom formatted",
      errorName: "ExplicitError",
      errorCode: 503,
      stack,
      meta: { requestId: "req-2" },
    });

    processSentryRecord(input, {}, mock.runtime);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect((captured as Error).name).toBe("ExplicitError");
    expect((captured as Error).message).toBe("remote boom");
    expect((captured as Error).stack).toBe(stack);
    expect((captured as Error & { code?: unknown }).code).toBe(503);
    expect(context.attributes[SentryAttributes.reconstructed]).toBe(true);
    expect(context.tags[SentryAttributes.reconstructed]).toBe(true);
  });

  it("does not capture partial or missing serialized fields and never fabricates from formatted text", () => {
    const mock = createMockSentryRuntime();
    const partial = record({
      message: "",
      filteredMessage: "Error: fabricated from filtered text\n at fake.ts:1",
      errorName: "PartialError",
      errorCode: 7,
      stack: " | partial - Stack trace:\nPartialError: partial\n at partial.ts:1",
      meta: { err: { name: "PartialError", message: "missing stack" } },
    });

    processSentryRecord(partial, {}, mock.runtime);

    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.error.mock.calls[0];
    expect(message).toBe(
      "Error: fabricated from filtered text\n at fake.ts:1"
    );
    expect(attributes).toMatchObject({
      [SentryAttributes.errorName]: "PartialError",
      [SentryAttributes.errorCode]: 7,
      [SentryAttributes.stack]:
        " | partial - Stack trace:\nPartialError: partial\n at partial.ts:1",
    });
    expect(attributes[SentryAttributes.reconstructed]).toBeUndefined();
    expect(mock.captureException).not.toHaveBeenCalled();

    const formattedOnly = record({
      message: "Error: fabricated",
      filteredMessage: "Error: fabricated\n    at fake.ts:2",
      meta: undefined,
    });
    processSentryRecord(formattedOnly, {}, mock.runtime);
    expect(mock.logger.error).toHaveBeenCalledTimes(2);
    expect(mock.captureException).not.toHaveBeenCalled();
    expect(
      mock.logger.error.mock.calls[1][1][SentryAttributes.reconstructed]
    ).toBeUndefined();
  });
});

describe("Sentry sanitizer and redaction", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("respects logging redaction and never un-redacts structured meta", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Redaction", {
      level: "silly",
      meta: true,
    });
    logger.info("redaction check", {
      password: "raw-password",
      token: "raw-token",
      nested: { authorization: "Bearer raw.jwt.token" },
      userId: "u-1",
    });

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const attributes = mock.logger.info.mock.calls[0][1];
    expect(attributes.password).toBe("[REDACTED]");
    expect(attributes.token).toBe("[REDACTED]");
    expect(attributes.nested.authorization).toBe("[REDACTED]");
    expect(attributes.userId).toBe("u-1");
    expect(JSON.stringify(attributes)).not.toContain("raw-");

    const customMock = createMockSentryRuntime();
    setSentryRuntime(customMock.runtime);
    const customLogger = new SentryLogger("CustomRedaction", {
      level: "silly",
      meta: true,
      redaction: { replacement: "***" },
    });
    customLogger.info("custom marker", { password: "raw-password" });
    expect(customMock.logger.info.mock.calls[0][1].password).toBe("***");
  });

  it("applies last-mile sanitizer redaction even when logging redaction is disabled", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("DisabledLoggingRedaction", {
      level: "silly",
      meta: true,
      redaction: { enabled: false },
    });
    const error = new Error("failed password=hunter2");
    error.stack = "Error: failed password=hunter2\n at fn.ts:1";

    logger.error("password=hunter2 authorization: Bearer secret.jwt", error, {
      password: "hunter2",
      apiKey: "key-123",
      nested: { authorization: "Bearer secret.jwt", safe: "ok" },
      userId: "u-1",
    });

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [, context] = mock.captureException.mock.calls[0];
    const loggerCall = mock.logger.error.mock.calls[0];
    const message = String(loggerCall[0]);
    const attributes = loggerCall[1];

    expect(message).not.toContain("hunter2");
    expect(message).not.toContain("secret.jwt");
    expect(attributes.password).toBe("[REDACTED]");
    expect(attributes.apiKey).toBe("[REDACTED]");
    expect(attributes.nested.authorization).toBe("[REDACTED]");
    expect(attributes.nested.safe).toBe("ok");
    expect(attributes.userId).toBe("u-1");

    const serializedContext = JSON.stringify({
      tags: context.tags,
      extra: context.extra,
      contexts: context.contexts,
      attributes: context.attributes,
    });
    expect(serializedContext).not.toContain("hunter2");
    expect(serializedContext).not.toContain("key-123");
    expect(serializedContext).not.toContain("secret.jwt");
  });

  it("strips reserved envelope keys from meta and attributes", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Reserved", {
      level: "silly",
      meta: true,
    });
    logger.info("reserved check", {
      level: "spoofed",
      time: "t",
      timestamp: "ts",
      pid: 1,
      hostname: "h",
      name: "n",
      msg: "m",
      message: "m2",
      err: { name: "Fake", message: "x", stack: "y" },
      stack: "fake stack",
      errorCode: 999,
      errorName: "FakeError",
      action: "fake-action",
      actionCode: 4,
      context: "fake.context",
      correlationId: "fake-cid",
      "decaf.level": "spoofed-decaf",
      userId: "u-1",
    });

    const attributes = mock.logger.info.mock.calls[0][1];
    expect(attributes[SentryAttributes.level]).toBe("info");
    expect(attributes[SentryAttributes.context]).toBe("Reserved");
    expect(attributes.userId).toBe("u-1");
    expect(attributes[SentryAttributes.action]).toBeUndefined();
    expect(attributes[SentryAttributes.actionCode]).toBeUndefined();
    expect(attributes[SentryAttributes.errorCode]).toBeUndefined();
    expect(attributes[SentryAttributes.errorName]).toBeUndefined();
    expect(attributes[SentryAttributes.correlationId]).toBeUndefined();
    for (const reserved of [
      "level",
      "time",
      "timestamp",
      "pid",
      "hostname",
      "name",
      "msg",
      "message",
      "err",
      "stack",
      "errorCode",
      "errorName",
      "action",
      "actionCode",
      "context",
      "correlationId",
    ]) {
      expect(attributes).not.toHaveProperty(reserved);
    }
  });

  it("supports configurable replacement via replacement, redaction and sanitizer options", () => {
    const replacements: Array<{
      options: Record<string, unknown>;
      expected: string;
    }> = [
      { options: { replacement: "<R1>" }, expected: "<R1>" },
      { options: { redaction: { replacement: "<R2>" } }, expected: "<R2>" },
      { options: { sanitizer: { replacement: "<R3>" } }, expected: "<R3>" },
    ];

    for (const { options, expected } of replacements) {
      const mock = createMockSentryRuntime();
      processSentryRecord(
        record({
          level: "info",
          message: "password=secret-value",
          filteredMessage: "password=secret-value",
          meta: { password: "secret-value", note: "token=secret-value" },
        }),
        options,
        mock.runtime
      );
      const [message, attributes] = mock.logger.info.mock.calls[0];
      expect(String(message)).toContain(expected);
      expect(String(message)).not.toContain("secret-value");
      expect(attributes.password).toBe(expected);
      expect(attributes.note).toContain(expected);
    }

    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    configureSentry({ sanitizer: { replacement: "<GLOBAL>" } });
    const globalLogger = new SentryLogger("GlobalReplacement", {
      level: "silly",
      meta: true,
      redaction: { enabled: false },
    });
    globalLogger.info("safe message", { password: "secret-value" });
    expect(mock.logger.info.mock.calls[0][1].password).toBe("<GLOBAL>");
  });

  it("treats replacement tokens literally in sanitizeSentryString and never preserves the secret", () => {
    const tokens = ["$&", "$'", "$`", "$$", "$1"];
    for (const replacement of tokens) {
      const sanitized = sanitizeSentryString("password=S3cr3t!", {
        replacement,
      });
      expect(sanitized).not.toContain("S3cr3t!");
      expect(sanitized).toBe(replacement);

      const embedded = sanitizeSentryString(
        "failed with password=S3cr3t!",
        { replacement }
      );
      expect(embedded).not.toContain("S3cr3t!");
      expect(embedded).toBe(`failed with ${replacement}`);
    }
  });

  it("keeps token-bearing sanitizer replacements literal at Sentry egress", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger(
      "TokenReplacement",
      {
        level: "silly",
        meta: true,
        redaction: { enabled: false },
      },
      { sanitizer: { replacement: "$&" } }
    );
    const error = new Error("failed with password=S3cr3t!") as Error &
      Record<string, any>;
    error.stack = "Error: failed with password=S3cr3t!\n at secret.ts:1";
    error.password = "S3cr3t!";
    error.note = "token=TOK123";
    error.nested = { authorization: "Bearer JWT.abc" };

    logger.error("failed with password=S3cr3t!", error, {
      password: "S3cr3t!",
      note: "token=TOK123",
      nested: { authorization: "Bearer JWT.abc" },
      userId: "u-1",
    });

    expect(mock.logger.error).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.error.mock.calls[0];
    expect(String(message)).toBe("failed with $&");
    expect(attributes.password).toBe("$&");
    expect(attributes.note).toBe("$&");
    expect(attributes.nested).toEqual({ authorization: "$&" });
    expect(attributes.userId).toBe("u-1");

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [capturedError, context] = mock.captureException.mock.calls[0];
    expect(capturedError).toBeInstanceOf(Error);
    expect((capturedError as Error).message).toBe("failed with $&");
    expect((capturedError as Error).stack).toBe(
      "Error: failed with $&\n at secret.ts:1"
    );
    expect((capturedError as any).password).toBe("$&");
    expect((capturedError as any).note).toBe("$&");
    expect((capturedError as any).nested).toEqual({ authorization: "$&" });

    const egressPayload = JSON.stringify({
      message,
      attributes,
      error: serializeCapturedError(capturedError),
      tags: context.tags,
      extra: context.extra,
      contexts: context.contexts,
      attributes: context.attributes,
    });
    expect(egressPayload).not.toContain("S3cr3t!");
    expect(egressPayload).not.toContain("TOK123");
    expect(egressPayload).not.toContain("JWT.abc");
  });

  it("handles circular, deep and throwing-getter values safely", () => {
    const circular: Record<string, unknown> = { ok: "yes" };
    circular.self = circular;
    expect(sanitizeSentryValue(circular)).toEqual({
      ok: "yes",
      self: "[Circular]",
    });

    let deep: Record<string, unknown> = { leaf: "value" };
    for (let i = 0; i < 20; i += 1) {
      deep = { nested: deep };
    }
    const sanitizedDeep = JSON.stringify(
      sanitizeSentryValue(deep, { maxDepth: 3 })
    );
    expect(sanitizedDeep).toContain("[MaxDepth]");

    const throwing: Record<string, unknown> = { ok: "fine" };
    Object.defineProperty(throwing, "bad", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });
    expect(sanitizeSentryValue(throwing)).toEqual({
      ok: "fine",
      bad: "[Unreadable]",
    });

    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("keys boom");
        },
      }
    );
    expect(sanitizeSentryAttributes(proxy)).toEqual({});
    expect(sanitizeSentryString("safe")).toBe("safe");

    const mock = createMockSentryRuntime();
    const meta: Record<string, unknown> = { ok: "yes" };
    meta.self = meta;
    processSentryRecord(
      record({
        level: "info",
        message: "safe",
        filteredMessage: "safe",
        meta,
      }),
      {},
      mock.runtime
    );
    expect(mock.logger.info.mock.calls[0][1].self).toBe("[Circular]");
  });

  it("keeps raw secrets out of logger attributes, breadcrumbs and capture context", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("Secrets", {
      level: "silly",
      meta: true,
      redaction: { enabled: false },
    });
    const error = plantedError();

    logger.action("secret_action", 7, {
      token: "TOK123",
      nested: { authorization: "Bearer JWT.abc" },
      note: "password=S3cr3t!",
    });
    logger.error("failed with password=S3cr3t!", error, {
      password: "S3cr3t!",
      token: "TOK123",
      note: "authorization: Bearer JWT.abc",
      user: { id: "u-1", password: "S3cr3t!" },
      organization: { id: "org-1" },
    });

    const errorCall = mock.logger.error.mock.calls[0];
    const infoCall = mock.logger.info.mock.calls[0];
    const loggerPayload = JSON.stringify({
      infoMessage: infoCall[0],
      infoAttributes: infoCall[1],
      errorMessage: errorCall[0],
      errorAttributes: errorCall[1],
    });
    const breadcrumbPayload = JSON.stringify(mock.addBreadcrumb.mock.calls);
    const capturedError = mock.captureException.mock.calls[0][0];
    expect(capturedError).not.toBe(error);
    expect(capturedError).toBeInstanceOf(Error);
    expect((capturedError as Error).name).toBe("SecretError");
    expect((capturedError as Error).message).toBe("failed with [REDACTED]");
    expect((capturedError as Error).stack).toBe(
      "SecretError: failed with [REDACTED]\n at secret.ts:1"
    );
    expect((capturedError as any).code).toBe(503);
    expect((capturedError as any).password).toBe("[REDACTED]");
    expect((capturedError as any).note).toBe("[REDACTED]");
    expect((capturedError as any).jwt).toBe("[REDACTED]");
    expect((capturedError as any).nested).toEqual({
      authorization: "[REDACTED]",
    });
    const capturedPayload = serializeCapturedError(capturedError);
    const captureContext = mock.captureException.mock.calls[0][1];
    const capturePayload = JSON.stringify({
      tags: captureContext.tags,
      extra: captureContext.extra,
      contexts: captureContext.contexts,
      attributes: captureContext.attributes,
    });
    for (const payload of [
      loggerPayload,
      breadcrumbPayload,
      capturedPayload,
      capturePayload,
    ]) {
      expect(payload).not.toContain("S3cr3t!");
      expect(payload).not.toContain("TOK123");
      expect(payload).not.toContain("JWT.abc");
    }
    expect(captureContext.tags[SentryAttributes.user]).toBe("u-1");
    expect(captureContext.tags[SentryAttributes.tenant]).toBe("org-1");
  });

  it("sanitizes planted error secrets at egress across direct logger and MiniLogger/Pino/Winston record-aware transports", () => {
    jest.spyOn(console, "error").mockImplementation();
    const pinoChunks: string[] = [];
    const { WinstonLogger } = loadWinstonSupport();
    const cases: Array<() => any> = [
      () => new SentryLogger("Direct", egressLoggerConfig()),
      () =>
        new MiniLogger("Mini", {
          ...egressLoggerConfig(),
          transports: [new SentryTransport()],
        }),
      () =>
        new PinoLogger("Pino", {
          ...egressLoggerConfig(),
          transports: [
            new SentryTransport(),
            {
              write(chunk: string) {
                pinoChunks.push(chunk);
              },
            },
          ],
        }),
      () => {
        const { sink } = createWinstonSink();
        return new WinstonLogger("Winston", {
          ...egressLoggerConfig(),
          transports: [new SentryTransport(), sink],
        });
      },
    ];

    for (const create of cases) {
      const mock = createMockSentryRuntime();
      setSentryRuntime(mock.runtime);
      const error = plantedError();
      const logger = create();

      logger.error("failed with password=S3cr3t!", error);

      expect(mock.captureException).toHaveBeenCalledTimes(1);
      const [captured] = mock.captureException.mock.calls[0];
      expect(captured).not.toBe(error);
      expect(captured).toBeInstanceOf(Error);
      expect((captured as Error).name).toBe("SecretError");
      expect((captured as Error).message).toBe("failed with [REDACTED]");
      expect((captured as Error).stack).toBe(
        "SecretError: failed with [REDACTED]\n at secret.ts:1"
      );
      expect((captured as any).code).toBe(503);
      expect((captured as any).password).toBe("[REDACTED]");
      expect((captured as any).note).toBe("[REDACTED]");
      expect((captured as any).jwt).toBe("[REDACTED]");
      expect((captured as any).nested).toEqual({
        authorization: "[REDACTED]",
      });
      const serialized = serializeCapturedError(captured);
      for (const secret of ["S3cr3t!", "TOK123", "JWT.abc"]) {
        expect(serialized).not.toContain(secret);
      }
    }
    expect(pinoChunks.length).toBeGreaterThan(0);
  });

  it("sanitizes planted secrets on reconstructed exception egress", () => {
    const mock = createMockSentryRuntime();
    processSentryRecord(
      record({
        message: "remote failed password=S3cr3t!",
        filteredMessage: "remote failed password=S3cr3t!",
        errorName: "RemoteError",
        errorCode: "token=TOK123",
        stack: "RemoteError: remote failed password=S3cr3t!\n at remote.ts:1",
        meta: {
          note: "authorization: Bearer JWT.abc",
          password: "S3cr3t!",
        },
        error: undefined,
      }),
      { redaction: { enabled: false } },
      mock.runtime
    );

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("RemoteError");
    expect((captured as Error).message).toBe("remote failed [REDACTED]");
    expect((captured as Error).stack).toBe(
      "RemoteError: remote failed [REDACTED]\n at remote.ts:1"
    );
    expect((captured as any).code).toBe("[REDACTED]");
    const payload = JSON.stringify({
      error: serializeCapturedError(captured),
      tags: context.tags,
      extra: context.extra,
      contexts: context.contexts,
      attributes: context.attributes,
    });
    for (const secret of ["S3cr3t!", "TOK123", "JWT.abc"]) {
      expect(payload).not.toContain(secret);
    }
  });

  it("sanitizes string Error.code values while preserving safe codes", () => {
    const error = new Error("failed");
    (error as Error & { code?: unknown }).code = "password=hunter2";
    const sanitized = sanitizeSentryValue(error) as Record<string, unknown>;
    expect(sanitized).toMatchObject({
      name: "Error",
      message: "failed",
      code: "[REDACTED]",
    });

    const safe = new Error("failed");
    (safe as Error & { code?: unknown }).code = "E_REGISTRY";
    expect(
      (sanitizeSentryValue(safe) as Record<string, unknown>).code
    ).toBe("E_REGISTRY");
  });

  it("sanitizes string errorCode and actionCode secrets in mapped attributes, tags and contexts", () => {
    const mock = createMockSentryRuntime();
    processSentryRecord(
      record({
        message: "remote failed password=S3cr3t!",
        filteredMessage: "remote failed password=S3cr3t!",
        error: new Error("remote failed password=S3cr3t!"),
        errorCode: "Bearer JWT.SECRET.VALUE",
      }),
      {},
      mock.runtime
    );

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [, context] = mock.captureException.mock.calls[0];
    expect(context.attributes[SentryAttributes.errorCode]).toBe("[REDACTED]");
    expect(context.tags[SentryAttributes.errorCode]).toBe("[REDACTED]");
    expect(context.contexts.decaf[SentryAttributes.errorCode]).toBe(
      "[REDACTED]"
    );
    const errorPayload = JSON.stringify({
      tags: context.tags,
      extra: context.extra,
      contexts: context.contexts,
      attributes: context.attributes,
    });
    expect(errorPayload).not.toContain("JWT.SECRET.VALUE");
    expect(errorPayload).not.toContain("S3cr3t!");

    const actionMock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: "login",
        filteredMessage: "login",
        action: "login",
        actionCode: "pwd=hunter2",
      }),
      {},
      actionMock.runtime
    );
    expect(actionMock.logger.info).toHaveBeenCalledTimes(1);
    const [, attributes] = actionMock.logger.info.mock.calls[0];
    expect(attributes[SentryAttributes.actionCode]).toBe("[REDACTED]");
    expect(actionMock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(
      actionMock.addBreadcrumb.mock.calls[0][0].data[SentryAttributes.actionCode]
    ).toBe("[REDACTED]");
    expect(
      JSON.stringify({
        attributes,
        breadcrumbs: actionMock.addBreadcrumb.mock.calls,
      })
    ).not.toContain("hunter2");
  });

  it("sanitizes string errorCode on reconstructed Errors and mapped attributes", () => {
    const mock = createMockSentryRuntime();
    const input = record({
      message: "remote boom",
      filteredMessage: "remote boom",
      errorName: "ExplicitError",
      errorCode: "password=hunter2",
      stack: " | remote boom - Stack trace:\nExplicitError: remote boom",
      meta: undefined,
    });

    const reconstructed = reconstructSerializedError(input);
    expect(reconstructed).toBeDefined();
    expect(
      (reconstructed?.error as Error & { code?: unknown }).code
    ).toBe("[REDACTED]");

    processSentryRecord(input, {}, mock.runtime);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect((captured as Error & { code?: unknown }).code).toBe("[REDACTED]");
    expect(context.attributes[SentryAttributes.errorCode]).toBe("[REDACTED]");
    expect(context.tags[SentryAttributes.errorCode]).toBe("[REDACTED]");
    expect(context.contexts.decaf[SentryAttributes.errorCode]).toBe(
      "[REDACTED]"
    );
    expect(
      JSON.stringify({
        tags: context.tags,
        extra: context.extra,
        contexts: context.contexts,
        attributes: context.attributes,
      })
    ).not.toContain("hunter2");
  });

  it("redacts A1 sensitive keys and JWT/pwd/pass sensitive patterns", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const logger = new SentryLogger("A1Secrets", {
      level: "silly",
      meta: true,
      redaction: { enabled: false },
    });

    logger.info(
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl pwd=hunter2 pass=letmein",
      {
        jwt: "JWT.TOKEN.VALUE",
        pwd: "hunter2",
        pass: "letmein-key",
        session: "session-secret",
        sessionId: "session-id-secret",
        safe: "ok",
      }
    );

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.info.mock.calls[0];
    expect(String(message)).not.toContain("eyJ");
    expect(String(message)).not.toContain("hunter2");
    expect(String(message)).not.toContain("letmein");
    expect(attributes.jwt).toBe("[REDACTED]");
    expect(attributes.pwd).toBe("[REDACTED]");
    expect(attributes.pass).toBe("[REDACTED]");
    expect(attributes.session).toBe("[REDACTED]");
    expect(attributes.sessionId).toBe("[REDACTED]");
    expect(attributes.safe).toBe("ok");
  });

  it("preserves numeric, boolean and bigint code semantics while sanitizing string codes", () => {
    const numericMock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: "numeric code",
        filteredMessage: "numeric code",
        errorCode: 503,
      }),
      {},
      numericMock.runtime
    );
    expect(
      numericMock.logger.info.mock.calls[0][1][SentryAttributes.errorCode]
    ).toBe(503);

    const actionMock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: "login",
        filteredMessage: "login",
        action: "login",
        actionCode: 201,
      }),
      {},
      actionMock.runtime
    );
    expect(
      actionMock.logger.info.mock.calls[0][1][SentryAttributes.actionCode]
    ).toBe(201);
    expect(
      actionMock.addBreadcrumb.mock.calls[0][0].data[SentryAttributes.actionCode]
    ).toBe(201);

    const booleanMock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: "boolean code",
        filteredMessage: "boolean code",
        errorCode: true,
      }),
      {},
      booleanMock.runtime
    );
    expect(
      booleanMock.logger.info.mock.calls[0][1][SentryAttributes.errorCode]
    ).toBe(true);

    const bigintMock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: "bigint code",
        filteredMessage: "bigint code",
        errorCode: 9007199254740993n,
      }),
      {},
      bigintMock.runtime
    );
    expect(
      bigintMock.logger.info.mock.calls[0][1][SentryAttributes.errorCode]
    ).toBe("9007199254740993");

    const boolReconstructed = reconstructSerializedError(
      record({
        message: "reconstructed boolean",
        errorName: "BooleanError",
        errorCode: false,
        stack: "BooleanError: reconstructed boolean\n at bool.ts:1",
      })
    );
    expect(
      (boolReconstructed?.error as Error & { code?: unknown }).code
    ).toBe(false);

    const bigintReconstructed = reconstructSerializedError(
      record({
        message: "reconstructed bigint",
        errorName: "BigIntError",
        errorCode: 42n,
        stack: "BigIntError: reconstructed bigint\n at big.ts:1",
      })
    );
    expect(
      (bigintReconstructed?.error as Error & { code?: unknown }).code
    ).toBe("42");
  });

  it("merges redaction.preservedRedactions with sanitizer.preservedRedactions", () => {
    const redactionMarker = "Bearer PRESERVED.REDACTION";
    const sanitizerMarker = "Bearer PRESERVED.SANITIZER";
    const options = {
      redaction: { replacement: "<R>", preservedRedactions: [redactionMarker] },
      sanitizer: { preservedRedactions: [sanitizerMarker] },
    } as any;

    const mapperResolved = resolveSentrySanitizerOptions(record(), options);
    const optionsResolved = sanitizerOptionsOf(options);
    for (const resolved of [mapperResolved, optionsResolved]) {
      expect(resolved.replacement).toBe("<R>");
      expect(resolved.preservedRedactions).toEqual(
        expect.arrayContaining([redactionMarker, sanitizerMarker])
      );
    }
    expect(mapperResolved.preservedRedactions).toEqual(
      expect.arrayContaining(["[REDACTED]"])
    );

    const mock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: redactionMarker,
        filteredMessage: redactionMarker,
        meta: {
          fromRedaction: redactionMarker,
          fromSanitizer: sanitizerMarker,
          secret: "Bearer OTHER.SECRET",
        },
      }),
      options,
      mock.runtime
    );

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.info.mock.calls[0];
    expect(message).toBe(redactionMarker);
    expect(attributes.fromRedaction).toBe(redactionMarker);
    expect(attributes.fromSanitizer).toBe(sanitizerMarker);
    expect(attributes.secret).toBe("<R>");
  });

  it("retains redaction.preservedRedactions from options in mapper sanitizer options", () => {
    const marker = "Bearer PRESERVED.MARKER";
    const resolved = resolveSentrySanitizerOptions(record(), {
      redaction: { replacement: "<R>", preservedRedactions: [marker] },
    } as any);
    expect(resolved.replacement).toBe("<R>");
    expect(resolved.preservedRedactions).toEqual(
      expect.arrayContaining(["[REDACTED]", marker])
    );

    const mock = createMockSentryRuntime();
    processSentryRecord(
      record({
        level: "info",
        message: marker,
        filteredMessage: marker,
        meta: { note: marker, other: "Bearer OTHER.SECRET" },
      }),
      { redaction: { replacement: "<R>", preservedRedactions: [marker] } } as any,
      mock.runtime
    );

    expect(mock.logger.info).toHaveBeenCalledTimes(1);
    const [message, attributes] = mock.logger.info.mock.calls[0];
    expect(message).toBe(marker);
    expect(attributes.note).toBe(marker);
    expect(attributes.other).toBe("<R>");
  });

  it("does not capture or emit actions for a disabled SentryTransport", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const transport = new SentryTransport({ enabled: false });
    transport.log(
      record({ level: "error", error: new Error("should not escape") })
    );
    expect(mock.logger.error).not.toHaveBeenCalled();
    expect(mock.captureException).not.toHaveBeenCalled();
  });
});
