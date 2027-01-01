import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  DEFAULT_CONTROL_LIMITS,
  DCP_VERSION,
  computeManifestRev,
  createControlServerDescriptor,
  evaluatePolicy,
  isProtectedSettingKey,
  isProtectedSettingOp,
  redactControlDetails,
  toControlError,
} from "../../../src/control";
import type { ControlPolicy } from "../../../src/control";

function allowAllPolicy(): ControlPolicy {
  return {
    policyRev: "pv_round4_all",
    profiles: [{ id: "all", allow: ["*"], deny: [] }],
  };
}

const server = createControlServerDescriptor({
  name: "control",
  plugin: "control",
  version: "1.0.0",
  deployment: "local",
});

function expectNoLeak(value: unknown, secrets: readonly string[]): void {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

describe("fourth-round control security regression fixes (SAA-6356)", () => {
  describe("B1 quoted and structured Authorization/Proxy-Authorization redaction", () => {
    const cases: Array<{ label: string; message: string; secrets: string[] }> = [
      {
        label: "JSON-quoted Authorization header with URL query token",
        message:
          'request failed url=https://api.example/x?token=public headers={"Authorization":"Token REAL_SECRET"}',
        secrets: ["REAL_SECRET", "Token REAL_SECRET"],
      },
      {
        label: "JSON-quoted lowercase proxy-authorization header with URL query token",
        message:
          'request failed url=https://api.example/x?token=public headers={"proxy-authorization":"SSWS REAL_SECRET"}',
        secrets: ["REAL_SECRET", "SSWS REAL_SECRET"],
      },
      {
        label: "single-quoted pair-array Authorization header with URL query token",
        message:
          "request failed url=https://api.example/x?token=public headers=['Authorization','Token REAL_SECRET']",
        secrets: ["REAL_SECRET", "Token REAL_SECRET"],
      },
      {
        label: "double-quoted pair-array Proxy-Authorization header with URL query token",
        message:
          'request failed url=https://api.example/x?token=public headers=["Proxy-Authorization","SSWS REAL_SECRET"]',
        secrets: ["REAL_SECRET", "SSWS REAL_SECRET"],
      },
      {
        label:
          "mixed Bearer token, provider key, URL query token, and JSON-quoted Authorization",
        message:
          'request failed Bearer abc123 key=sk_live_abcdef1234567890 headers={"Authorization":"Token REAL_SECRET"} status=403 url=https://api.example/x?token=public',
        secrets: [
          "abc123",
          "sk_live_abcdef1234567890",
          "REAL_SECRET",
          "Token REAL_SECRET",
        ],
      },
      {
        label:
          "pair-array Authorization followed by Bearer token and provider key",
        message:
          "request failed url=https://api.example/x?token=public headers=['Authorization','Token REAL_SECRET'] retry=Bearer abc123 key=sk_live_abcdef1234567890",
        secrets: [
          "abc123",
          "sk_live_abcdef1234567890",
          "REAL_SECRET",
          "Token REAL_SECRET",
        ],
      },
    ];

    it("leaks no header credential in ControlError.message and toInfo()", () => {
      for (const { message, secrets } of cases) {
        const error = new ControlError("VALIDATION", message);
        expectNoLeak(error.message, secrets);
        expectNoLeak(error.toInfo(), secrets);
        expect(error.toInfo().message).toContain("[redacted]");
      }
    });

    it("leaks no header credential through toControlError(...).toInfo()", () => {
      for (const { message, secrets } of cases) {
        const normalized = toControlError(new Error(message)).toInfo();
        expectNoLeak(normalized, secrets);
        expect(normalized.message).toContain("[redacted]");
      }
    });

    it("leaks no header credential in redactControlDetails string and array values under non-secret keys", () => {
      for (const { message, secrets } of cases) {
        const redacted = redactControlDetails({
          note: message,
          upstream: [message],
          headers: message,
        });
        expectNoLeak(redacted, secrets);
        expect(redacted?.note).toContain("[redacted]");
        expect(redacted?.upstream).toEqual([expect.stringContaining("[redacted]")]);
        expect(redacted?.headers).toContain("[redacted]");
        expectNoLeak(new ControlError("VALIDATION", message, {
          details: { note: message, upstream: [message], headers: [message] },
        }).toInfo(), secrets);
      }
    });

    it("keeps partial URL query redaction without whole-message redaction", () => {
      const url = "https://api.example/x?token=SECRET123";
      const redacted = redactControlDetails({
        note: url,
        upstream: [url],
        headers: url,
      });
      expect(redacted).toEqual({
        note: "https://api.example/x?[redacted]",
        upstream: ["https://api.example/x?[redacted]"],
        headers: "https://api.example/x?[redacted]",
      });
      expectNoLeak(redacted, ["SECRET123"]);

      const error = new ControlError("VALIDATION", url);
      expect(error.message).toContain("https://api.example/x?[redacted]");
      expect(error.message).not.toBe("[redacted]");
      expect(error.toInfo().message).toContain(
        "https://api.example/x?[redacted]"
      );
      expectNoLeak(error.toInfo(), ["SECRET123"]);
    });
  });

  describe("F4 lowercase and title-case concatenated protected settings", () => {
    const protectedNames = [
      "authsecret",
      "rlsconfig",
      "tenantidvalue",
      "rowlevelsecurityenabled",
      "Authsecret",
      "Rlsconfig",
    ];
    const benignNames = ["monkey", "keyboard"];

    it("treats lowercase and title-case concatenations as protected keys and ops", () => {
      for (const name of protectedNames) {
        expect(isProtectedSettingKey(name)).toBe(true);
        expect(isProtectedSettingOp(name)).toBe(true);
      }
    });

    it("leaves benign monkey and keyboard names unprotected", () => {
      for (const name of benignNames) {
        expect(isProtectedSettingKey(name)).toBe(false);
        expect(isProtectedSettingOp(name)).toBe(false);
      }
    });

    it("denies corresponding protected ops under an allow-all policy", () => {
      for (const name of protectedNames) {
        const decision = evaluatePolicy(allowAllPolicy(), {
          principal: "user-1",
          channel: "tool",
          op: { surface: name, name: "set", risk: "write", tier: "app" },
        });
        expect(decision).toMatchObject({
          allow: false,
          decision: "deny",
          reasonCode: "PROTECTED_SETTING",
          surface: name,
        });
      }
    });

    it("denies corresponding protected setting keys and args under an allow-all policy", () => {
      for (const name of protectedNames) {
        const byKey = evaluatePolicy(allowAllPolicy(), {
          principal: "user-1",
          channel: "tool",
          op: { surface: "settings", name: "set", risk: "write", tier: "app" },
          settingKey: `settings.${name}`,
        });
        expect(byKey).toMatchObject({
          allow: false,
          decision: "deny",
          reasonCode: "PROTECTED_SETTING",
          entry: `settings.${name}`,
        });

        const byArgs = evaluatePolicy(allowAllPolicy(), {
          principal: "user-1",
          channel: "tool",
          op: { surface: "settings", name: "set", risk: "write", tier: "app" },
          args: { key: name, value: 1 },
        });
        expect(byArgs).toMatchObject({
          allow: false,
          decision: "deny",
          reasonCode: "PROTECTED_SETTING",
          entry: name,
        });
      }
    });
  });

  describe("F9 top-level manifest version v", () => {
    function expectValidationError(fn: () => unknown): ControlError {
      let thrown: unknown;
      try {
        fn();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ControlError);
      const err = thrown as ControlError;
      expect(err.controlCode).toBe("VALIDATION");
      expect(err.message).toContain("manifest is not JSON-serializable");
      return err;
    }

    it("rejects non-JSON top-level v values with VALIDATION", () => {
      const badValues: Array<[string, unknown]> = [
        ["bigint", 5n],
        ["function", () => "dcp-1"],
        ["symbol", Symbol("dcp-1")],
      ];
      for (const [, value] of badValues) {
        expectValidationError(() =>
          computeManifestRev({
            v: value as never,
            server,
            surfaces: [],
            limits: DEFAULT_CONTROL_LIMITS,
          })
        );
      }
    });

    it("still computes a sha256 revision for a valid v", () => {
      const rev = computeManifestRev({
        v: DCP_VERSION,
        server,
        surfaces: [],
        limits: DEFAULT_CONTROL_LIMITS,
      });
      expect(rev).toMatch(/^sha256:[0-9a-f]{64}$/);
    });
  });
});
