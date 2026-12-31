import { describe, expect, it } from "@jest/globals";
import {
  DefaultLoggingConfig,
  DefaultRedactionKeys,
  DefaultRedactionPatterns,
  RedactingFilter,
  type LoggingConfig,
} from "@decaf-ts/logging";
import {
  SentrySensitiveKeys,
  SentrySensitivePatterns,
} from "../../src/sentry/constants";
import { sanitizeSentryString, sanitizeSentryValue } from "../../src/sentry";

const JWT_SHAPE = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl";
const SENSITIVE_KEYS = [
  "pass",
  "pwd",
  "jwt",
  "session",
  "sessionId",
  "idToken",
];

describe("Sentry and logging redaction parity", () => {
  it("keeps DefaultRedactionKeys and DefaultRedactionPatterns in exact parity with Sentry constants", () => {
    expect(DefaultRedactionKeys).toEqual(SentrySensitiveKeys);
    expect(DefaultRedactionPatterns).toEqual(SentrySensitivePatterns);
  });

  it("redacts JWT-shaped strings and new sensitive keys with the default logging filter", () => {
    const config = {
      ...DefaultLoggingConfig,
      redaction: { enabled: true, replacement: "[REDACTED]" },
    } as LoggingConfig;
    const filter = new RedactingFilter();
    const meta = Object.fromEntries(
      SENSITIVE_KEYS.map((key) => [key, `value-${key}`])
    );

    expect(filter.filter(config, JWT_SHAPE, ["Ctx"])).toBe("[REDACTED]");
    expect(
      filter.filterMeta(config, { ...meta, note: JWT_SHAPE, userId: "u-1" }, [
        "Ctx",
      ])
    ).toEqual({
      ...Object.fromEntries(
        SENSITIVE_KEYS.map((key) => [key, "[REDACTED]"])
      ),
      note: "[REDACTED]",
      userId: "u-1",
    });
  });

  it("redacts JWT-shaped strings and new sensitive keys with the Sentry sanitizer", () => {
    const meta = Object.fromEntries(
      SENSITIVE_KEYS.map((key) => [key, `value-${key}`])
    );

    expect(sanitizeSentryString(JWT_SHAPE)).toBe("[REDACTED]");
    expect(
      sanitizeSentryValue({ ...meta, note: JWT_SHAPE, userId: "u-1" })
    ).toEqual({
      ...Object.fromEntries(
        SENSITIVE_KEYS.map((key) => [key, "[REDACTED]"])
      ),
      note: "[REDACTED]",
      userId: "u-1",
    });
  });
});
