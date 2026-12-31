import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { ErrorHandler } from "@angular/core";
import { resetSentryState } from "../../src/sentry";
import {
  DECAF_SENTRY_ANGULAR_CONFIG,
  DecafSentryErrorHandler,
  resetDecafSentryAngularState,
  loadSentryAngularRuntime,
  setDecafSentryAngularEnabled,
  setSentryAngularRuntime,
} from "../../src/sentry/angular";
import {
  createAngularRootInjector,
  createMockSentryAngularRuntime,
} from "../helpers/sentry-angular";

function serializeCaptured(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify({
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...(value as unknown as Record<string, unknown>),
    });
  }
  return JSON.stringify(value);
}

function expectSanitizedErrorContext(
  context: unknown,
  secrets: string[] = []
): void {
  expect(context).toBeInstanceOf(Object);
  const record = context as Record<string, unknown>;
  expect(Object.keys(record).filter((key) => key !== "level")).toEqual([]);
  if ("level" in record) expect(record["level"]).toBe("error");
  for (const secret of secrets) {
    expect(JSON.stringify(record)).not.toContain(secret);
  }
}

describe("DecafSentryErrorHandler", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("extends Angular ErrorHandler", () => {
    const handler = new DecafSentryErrorHandler();
    expect(handler).toBeInstanceOf(ErrorHandler);
    expect(typeof handler.handleError).toBe("function");
  });

  it("captures a sanitized Error clone from a config runtime", () => {
    const mock = createMockSentryAngularRuntime();
    const handler = new DecafSentryErrorHandler({
      runtime: mock.runtime,
    });
    const error = Object.assign(new Error("handler boom"), {
      code: 500,
      detail: "extra detail",
      nested: { userId: "u-1" },
    });
    error.stack = "Error: handler boom\n    at handler.ts:1:1";

    handler.handleError(error);
    handler.handleError(error);

    expect(mock.captureException).toHaveBeenCalledTimes(2);
    const [first, firstContext] = mock.captureException.mock.calls[0];
    const [second] = mock.captureException.mock.calls[1];
    expect(first).not.toBe(error);
    expect(second).not.toBe(error);
    expect(first).not.toBe(second);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).name).toBe("Error");
    expect((first as Error).message).toBe("handler boom");
    expect((first as Error).stack).toBe(
      "Error: handler boom\n    at handler.ts:1:1"
    );
    expect((first as any).code).toBe(500);
    expect((first as any).detail).toBe("extra detail");
    expect((first as any).nested).toEqual({ userId: "u-1" });
    expectSanitizedErrorContext(firstContext);
    expect(mock.startInactiveSpan).not.toHaveBeenCalled();
    expect(mock.captureMessage).not.toHaveBeenCalled();
  });

  it("captures a sanitized Error clone once from the globally installed runtime", () => {
    const mock = createMockSentryAngularRuntime();
    setSentryAngularRuntime(mock.runtime);
    const handler = new DecafSentryErrorHandler();
    const error = new Error("global runtime boom");

    handler.handleError(error);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("global runtime boom");
    expectSanitizedErrorContext(context);
  });

  it("is a no-op when enabled is false even with a runtime configured", () => {
    const mock = createMockSentryAngularRuntime();
    const handler = new DecafSentryErrorHandler({
      enabled: false,
      runtime: mock.runtime,
    });

    expect(() => handler.handleError(new Error("disabled"))).not.toThrow();
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("is a no-op when globally disabled and uses the default config manually", () => {
    const mock = createMockSentryAngularRuntime();
    setDecafSentryAngularEnabled(false);
    setSentryAngularRuntime(mock.runtime);
    const handler = new DecafSentryErrorHandler();

    expect(() => handler.handleError(new Error("globally disabled"))).not.toThrow();
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("uses the default config token through Angular DI", () => {
    const mock = createMockSentryAngularRuntime();
    setSentryAngularRuntime(mock.runtime);
    const injector = createAngularRootInjector();
    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual({});

    const handler = injector.get(DecafSentryErrorHandler) as ErrorHandler;
    expect(handler).toBeInstanceOf(DecafSentryErrorHandler);
    const error = new Error("di default boom");
    handler.handleError(error);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("di default boom");
  });

  it("uses the default config token through DI when globally disabled", () => {
    const mock = createMockSentryAngularRuntime();
    setDecafSentryAngularEnabled(false);
    setSentryAngularRuntime(mock.runtime);
    const injector = createAngularRootInjector();
    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual({
      enabled: false,
    });

    const handler = injector.get(DecafSentryErrorHandler) as ErrorHandler;
    expect(() => handler.handleError(new Error("di disabled"))).not.toThrow();
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("does not throw and clears pending work when the optional peer is missing", async () => {
    const handler = new DecafSentryErrorHandler();
    const error = new Error("no peer installed");

    expect(() => handler.handleError(error)).not.toThrow();
    expect(await loadSentryAngularRuntime()).toBeUndefined();

    const mock = createMockSentryAngularRuntime();
    setSentryAngularRuntime(mock.runtime);
    expect(mock.captureException).not.toHaveBeenCalled();

    const later = new Error("after runtime installed");
    handler.handleError(later);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(later);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("after runtime installed");
  });

  it("sanitizes a secret-bearing error before it reaches Sentry egress", () => {
    const mock = createMockSentryAngularRuntime();
    const handler = new DecafSentryErrorHandler({ runtime: mock.runtime });
    const error = Object.assign(
      new Error("login failed password=S3cr3t! token=TOK123"),
      {
        code: 401,
        password: "S3cr3t!",
        note: "authorization: Bearer JWT.abc",
        nested: { resetToken: "TOK123", safe: "visible" },
      }
    );
    error.stack =
      "Error: login failed password=S3cr3t!\n    at /reset?password=S3cr3t!&token=TOK123";

    handler.handleError(error);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("Error");
    expect((captured as Error).message).toBe(
      "login failed [REDACTED] [REDACTED]"
    );
    expect((captured as Error).stack).not.toContain("S3cr3t!");
    expect((captured as Error).stack).not.toContain("TOK123");
    expect((captured as any).code).toBe(401);
    expect((captured as any).password).toBe("[REDACTED]");
    expect((captured as any).note).toBe("[REDACTED]");
    expect((captured as any).nested).toEqual({
      resetToken: "[REDACTED]",
      safe: "visible",
    });
    expectSanitizedErrorContext(context, ["S3cr3t!", "TOK123", "JWT.abc"]);

    const capturedPayload = serializeCaptured(captured);
    for (const secret of ["S3cr3t!", "TOK123", "JWT.abc"]) {
      expect(capturedPayload).not.toContain(secret);
    }
    expect(error.message).toContain("S3cr3t!");
    expect(error.message).toContain("TOK123");
  });

  it("applies resolved sanitizer options to captured errors", () => {
    const mock = createMockSentryAngularRuntime();
    const handler = new DecafSentryErrorHandler({
      runtime: mock.runtime,
      sanitizer: { replacement: "[MASKED]" },
    });
    const error = new Error("failed password=S3cr3t!");

    handler.handleError(error);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("failed [MASKED]");
    expect(JSON.stringify(context)).not.toContain("S3cr3t!");
  });

  it("swallows a throwing captureException without propagating", () => {
    const mock = createMockSentryAngularRuntime();
    mock.captureException.mockImplementation(() => {
      throw new Error("capture failed");
    });
    const handler = new DecafSentryErrorHandler({ runtime: mock.runtime });
    expect(() => handler.handleError(new Error("boom"))).not.toThrow();
    expect(mock.captureException).toHaveBeenCalledTimes(1);
  });
});
