import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  buildControlManifest,
  createControlServerDescriptor,
  evaluatePolicy,
  isProtectedSettingKey,
  isProtectedSettingOp,
  redactControlDetails,
  toControlError,
} from "../../../src/control";
import type {
  ControlEventDescriptor,
  ControlOpDescriptor,
  ControlPolicy,
  ControlQueryDescriptor,
} from "../../../src/control";

function expectControlError(fn: () => unknown, code: string): ControlError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ControlError);
  expect((thrown as ControlError).controlCode).toBe(code);
  return thrown as ControlError;
}

function allowAllPolicy(): ControlPolicy {
  return {
    policyRev: "pv_round2_all",
    profiles: [{ id: "all", allow: ["*"], deny: [] }],
  };
}

const server = createControlServerDescriptor({
  name: "control",
  plugin: "control",
  version: "1.0.0",
  deployment: "local",
});

describe("second-round control security regression fixes (SAA-6372)", () => {
  describe("F4 acronym and compound protected segments", () => {
    const protectedNames = [
      "RLSConfig",
      "APISecret",
      "JWTAuth",
      "RBACPolicy",
      "HTTPSecurity",
      "rowlevelsecurity",
      "tenantid",
    ];

    it("treats protected acronym and compound names as protected keys", () => {
      for (const key of protectedNames) {
        expect(isProtectedSettingKey(key)).toBe(true);
      }
    });

    it("treats protected acronym and compound names as protected ops", () => {
      for (const op of protectedNames) {
        expect(isProtectedSettingOp(op)).toBe(true);
      }
    });

    it("denies acronym and compound protected ops under an allow-all policy", () => {
      for (const [surface, name] of [
        ["APISecret", "rotate"],
        ["RLSConfig", "mode"],
      ] as const) {
        const decision = evaluatePolicy(allowAllPolicy(), {
          principal: "user-1",
          channel: "tool",
          op: { surface, name, risk: "write", tier: "app" },
        });
        expect(decision).toMatchObject({
          allow: false,
          decision: "deny",
          reasonCode: "PROTECTED_SETTING",
          op: `${surface}.${name}`,
          surface,
        });
      }
    });
  });

  describe("F5 empty-username URL and authorization header redaction", () => {
    const dsn = "redis://:p4ssw0rd@cache.internal:6379/0";
    const basicAuth = "Authorization: Basic dXNlcjpwYXNzd29yZA==";
    const proxyAuth = "proxy-authorization: Basic cHJveHk6cGFzcw==";
    const secrets = [
      "p4ssw0rd",
      "dXNlcjpwYXNzd29yZA==",
      "cHJveHk6cGFzcw==",
    ];

    it("redacts credentials from details values without relying on secret-key names", () => {
      const redacted = redactControlDetails({
        note: dsn,
        authHeader: basicAuth,
        proxyHeader: proxyAuth,
        headers: [
          basicAuth,
          "Authorization: Digest dXNlcjpwYXNz",
          "Authorization: Negotiate TlRMTVNTUAAB",
          "proxy-authorization: NTLM TlRMTVNTUAAB",
        ],
      });
      expect(redacted).toBeDefined();
      const serialized = JSON.stringify(redacted);
      for (const secret of [
        ...secrets,
        "dXNlcjpwYXNz",
        "TlRMTVNTUAAB",
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(redacted?.note).toBe(
        "redis://[redacted]@cache.internal:6379/0"
      );
      expect(redacted?.authHeader).toBe("[redacted]");
      expect(redacted?.proxyHeader).toBe("[redacted]");
      expect(redacted?.headers).toEqual([
        "[redacted]",
        "[redacted]",
        "[redacted]",
        "[redacted]",
      ]);
    });

    it("redacts credentials from normalized error messages", () => {
      const info = toControlError(
        new Error(`cache failed ${dsn} ${basicAuth} ${proxyAuth}`)
      ).toInfo();
      const serialized = JSON.stringify(info);
      for (const secret of secrets) {
        expect(serialized).not.toContain(secret);
      }
      expect(info.message).not.toContain("p4ssw0rd@");
      expect(info.message).toContain("[redacted]");
    });

    it("redacts credentials from ControlError messages and details", () => {
      const error = new ControlError(
        "VALIDATION",
        `upstream ${dsn} ${basicAuth} ${proxyAuth}`,
        {
          details: {
            note: dsn,
            authHeader: basicAuth,
            proxyHeader: proxyAuth,
          },
        }
      );
      const info = error.toInfo();
      const serialized = JSON.stringify(info);
      for (const secret of secrets) {
        expect(serialized).not.toContain(secret);
      }
      expect(info.details?.note).toBe(
        "redis://[redacted]@cache.internal:6379/0"
      );
      expect(info.details?.authHeader).toBe("[redacted]");
      expect(info.details?.proxyHeader).toBe("[redacted]");
    });
  });

  describe("F9 circular descriptors in buildControlManifest", () => {
    it("throws ControlError VALIDATION for a circular op descriptor", () => {
      const circularOp: Record<string, unknown> = {
        kind: "execute",
        risk: "read",
        tier: "read",
        version: 1,
        summary: "Circular op",
        args: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      };
      circularOp.self = circularOp;
      const error = expectControlError(
        () =>
          buildControlManifest({
            server,
            surfaces: [
              {
                id: "demo",
                version: 1,
                ops: { run: circularOp as unknown as ControlOpDescriptor },
              },
            ],
          }),
        "VALIDATION"
      );
      expect(error.message).toContain("manifest is not JSON-serializable");
    });

    it("throws ControlError VALIDATION for a circular query descriptor", () => {
      const circularQuery: Record<string, unknown> = {
        version: 1,
        summary: "Circular query",
      };
      circularQuery.self = circularQuery;
      const error = expectControlError(
        () =>
          buildControlManifest({
            server,
            surfaces: [
              {
                id: "demo",
                version: 1,
                queries: {
                  list: circularQuery as unknown as ControlQueryDescriptor,
                },
              },
            ],
          }),
        "VALIDATION"
      );
      expect(error.message).toContain("manifest is not JSON-serializable");
    });

    it("throws ControlError VALIDATION for a circular event descriptor", () => {
      const circularEvent: Record<string, unknown> = {
        version: 1,
        summary: "Circular event",
      };
      circularEvent.self = circularEvent;
      const error = expectControlError(
        () =>
          buildControlManifest({
            server,
            surfaces: [
              {
                id: "demo",
                version: 1,
                events: {
                  changed: circularEvent as unknown as ControlEventDescriptor,
                },
              },
            ],
          }),
        "VALIDATION"
      );
      expect(error.message).toContain("manifest is not JSON-serializable");
    });
  });
});
