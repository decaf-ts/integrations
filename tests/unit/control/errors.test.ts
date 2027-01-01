import { describe, it, expect } from "@jest/globals";
import {
  CONTROL_ERROR_CODES,
  CONTROL_LIMITS,
  DEFAULT_CONTROL_LIMITS,
  DEFAULT_STATUS_CODE,
  DEFAULT_SUBSCRIPTION_BUFFER_SIZE,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  DCP_VERSION,
  ControlError,
  assertControl,
  controlError,
  controlErrorInfo,
  isControlError,
  redactControlDetails,
  toControlError,
} from "../../../src/control";

describe("control constants and errors", () => {
  it("exposes the dcp-1 protocol constants and limits", () => {
    expect(DCP_VERSION).toBe("dcp-1");
    expect(DEFAULT_CONTROL_LIMITS).toEqual({
      maxBatchSteps: 32,
      maxSchemaBytes: 65536,
      maxWaitMs: 120000,
      maxResultBytes: 262144,
    });
    expect(CONTROL_LIMITS).toBe(DEFAULT_CONTROL_LIMITS);
    expect(Object.isFrozen(DEFAULT_CONTROL_LIMITS)).toBe(true);
    expect(DEFAULT_SUBSCRIPTION_BUFFER_SIZE).toBe(256);
    expect(DEFAULT_SUBSCRIPTION_TTL_MS).toBe(300000);
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(30000);
    expect(DEFAULT_STATUS_CODE).toBe(500);
    expect(CONTROL_ERROR_CODES).toContain("VALIDATION");
    expect(CONTROL_ERROR_CODES).toContain("STALE_REVISION");
    expect(CONTROL_ERROR_CODES).toContain("APPROVAL_REQUIRED");
    expect(CONTROL_ERROR_CODES).toContain("CAPABILITY_UNAVAILABLE");
    expect(new Set(CONTROL_ERROR_CODES).size).toBe(CONTROL_ERROR_CODES.length);
  });

  it("constructs ControlError in the decaf error hierarchy with stable codes", () => {
    const error = controlError("STALE_REVISION", "stale", {
      expected: 1,
      current: 2,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ControlError);
    expect(isControlError(error)).toBe(true);
    expect(error.name).toBe("ControlError");
    expect(error.controlCode).toBe("STALE_REVISION");
    expect(error.errorCode).toBe("STALE_REVISION");
    expect(error.message).toContain("stale");
    expect(error.details).toEqual({ expected: 1, current: 2 });
    expect(error.toInfo()).toEqual({
      code: "STALE_REVISION",
      message: error.message,
      details: { expected: 1, current: 2 },
    });
    expect(error.toPayload()).toEqual({
      error: {
        code: "STALE_REVISION",
        message: error.message,
        details: { expected: 1, current: 2 },
      },
    });
    expect(error.toJSON()).toEqual(error.toPayload());
  });

  it("omits details from the error info when none were provided", () => {
    const error = new ControlError("NOT_FOUND", "missing");
    expect(error.details).toBeUndefined();
    expect(error.toInfo().code).toBe("NOT_FOUND");
    expect(error.toInfo().message).toContain("missing");
  });

  it("redacts secret-like keys and nested values from control errors", () => {
    const details = {
      token: "plain-token",
      nested: { password: "p", ok: 1, apiKey: "k" },
      list: [{ secret: "s" }, { ok: 2 }, "contains token"],
      authorization: "Bearer abc",
      plain: "visible",
    };
    const redacted = redactControlDetails(details);
    expect(redacted).toEqual({
      token: "[redacted]",
      nested: { password: "[redacted]", ok: 1, apiKey: "[redacted]" },
      list: [{ secret: "[redacted]" }, { ok: 2 }, "[redacted]"],
      authorization: "[redacted]",
      plain: "visible",
    });
    expect(redactControlDetails(undefined)).toBeUndefined();
    const error = new ControlError("VALIDATION", "bad", { details });
    expect(error.details).not.toHaveProperty("token", "plain-token");
    expect(error.details).toEqual(redacted);
  });

  it("handles circular detail structures without recursing forever", () => {
    const details: Record<string, unknown> = { ok: true };
    details.self = details;
    const redacted = redactControlDetails(details);
    expect(redacted).toEqual({ ok: true, self: { redacted: "[circular]" } });
  });

  it("normalizes arbitrary thrown values into ControlError", () => {
    const existing = new ControlError("CONFLICT", "already there");
    expect(toControlError(existing)).toBe(existing);
    expect(toControlError(existing, "INTERNAL", "fallback")).toBe(existing);

    const cause = new Error("boom");
    const wrapped = toControlError(cause, "NOT_FOUND", "fallback");
    expect(wrapped).toBeInstanceOf(ControlError);
    expect(wrapped.controlCode).toBe("NOT_FOUND");
    expect(wrapped.message).toContain("boom");
    expect((wrapped as unknown as { cause?: unknown }).cause).toBe(cause);

    const stringWrapped = toControlError("bad input");
    expect(stringWrapped.controlCode).toBe("INTERNAL");
    expect(stringWrapped.message).toContain("bad input");

    const unknownWrapped = toControlError({ weird: true });
    expect(unknownWrapped.controlCode).toBe("INTERNAL");
    expect(unknownWrapped.message).toContain("control operation failed");

    expect(controlErrorInfo(cause)).toMatchObject({
      code: "INTERNAL",
    });
    expect(controlErrorInfo(cause).message).toContain("boom");
    expect(isControlError(cause)).toBe(false);
  });

  it("assertControl throws ControlError with code and details when false", () => {
    expect(() => assertControl(true, "VALIDATION", "ok")).not.toThrow();
    let thrown: unknown;
    try {
      assertControl(false, "POLICY_DENIED", "nope", { entry: "os.*" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("POLICY_DENIED");
    expect((thrown as ControlError).details).toEqual({ entry: "os.*" });
  });
});
