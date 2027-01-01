import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  DEFAULT_CONTROL_LIMITS,
  DCP_VERSION,
  buildControlManifest,
  computeManifestRev,
  createControlServerDescriptor,
  evaluatePolicy,
  isProtectedSettingKey,
  isProtectedSettingOp,
  redactControlDetails,
  toControlError,
} from "../../../src/control";
import type {
  ControlPolicy,
  ControlServerDescriptor,
} from "../../../src/control";

function allowAllPolicy(): ControlPolicy {
  return {
    policyRev: "pv_round3_all",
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

describe("third-round control security regression fixes (SAA-6375)", () => {
  describe("F5 full Authorization and Proxy-Authorization header redaction", () => {
    const digestHeader =
      'Authorization: Digest username="Mufasa", realm="test", ' +
      'nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", uri="/dir/index.html", ' +
      'response="6629fae49393a05397450978507c4ef1", ' +
      'opaque="5ccc069c403ebaf9f0171e9517f40e41"';
    const digestSecrets = [
      "Mufasa",
      'realm="test"',
      "dcd98b7102dd2f0e8b11d0f600bfb0c093",
      "/dir/index.html",
      "6629fae49393a05397450978507c4ef1",
      "5ccc069c403ebaf9f0171e9517f40e41",
    ];

    it("redacts a full RFC Digest header from errors, normalized errors, and details", () => {
      const error = new ControlError(
        "VALIDATION",
        `upstream rejected ${digestHeader}`
      );
      expectNoLeak(error.message, digestSecrets);
      expectNoLeak(error.toInfo(), digestSecrets);
      expect(error.message).toContain("[redacted]");

      const normalized = toControlError(
        new Error(`proxy failed ${digestHeader}`)
      ).toInfo();
      expectNoLeak(normalized, digestSecrets);
      expect(normalized.message).toContain("[redacted]");

      const redacted = redactControlDetails({
        note: digestHeader,
        upstream: [digestHeader, `forwarded ${digestHeader}`],
      });
      expectNoLeak(redacted, digestSecrets);
      expect(redacted).toEqual({
        note: "[redacted]",
        upstream: ["[redacted]", "forwarded [redacted]"],
      });
    });

    const arbitraryHeaders: Array<{ header: string; secrets: string[] }> = [
      {
        header: "Authorization: Token tok_secret_12345",
        secrets: ["tok_secret_12345"],
      },
      {
        header: "Authorization: ApiKey api_key_secret_12345",
        secrets: ["api_key_secret_12345"],
      },
      {
        header: "Authorization: SSWS ssws_secret_12345",
        secrets: ["ssws_secret_12345"],
      },
      {
        header:
          "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE, " +
          "SignedHeaders=host;x-amz-date, " +
          "Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024",
        secrets: [
          "AKIAIOSFODNN7EXAMPLE",
          "host;x-amz-date",
          "fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024",
        ],
      },
      {
        header: "Proxy-Authorization: Token proxytok_secret_12345",
        secrets: ["proxytok_secret_12345"],
      },
      {
        header: "Proxy-Authorization: ApiKey proxyapi_secret_12345",
        secrets: ["proxyapi_secret_12345"],
      },
      {
        header: "Proxy-Authorization: SSWS proxyssws_secret_12345",
        secrets: ["proxyssws_secret_12345"],
      },
      {
        header:
          "Proxy-Authorization: AWS4-HMAC-SHA256 " +
          "Credential=AKIAIOSFODNN7PROXY, SignedHeaders=host, " +
          "Signature=aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666",
        secrets: [
          "AKIAIOSFODNN7PROXY",
          "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666",
        ],
      },
    ];

    it("redacts arbitrary authorization schemes to [redacted] when whole string", () => {
      for (const { header, secrets } of arbitraryHeaders) {
        const redacted = redactControlDetails({
          note: header,
          upstream: [header],
        });
        expectNoLeak(redacted, secrets);
        expect(redacted).toEqual({
          note: "[redacted]",
          upstream: ["[redacted]"],
        });
        expectNoLeak(new ControlError("VALIDATION", header).toInfo(), secrets);
      }
    });

    it("leaks no arbitrary-scheme credentials when embedded in messages", () => {
      for (const { header, secrets } of arbitraryHeaders) {
        const message = `upstream failure ${header} status=403`;
        const error = new ControlError("VALIDATION", message);
        expectNoLeak(error.message, secrets);
        expectNoLeak(error.toInfo(), secrets);

        const normalized = toControlError(new Error(message)).toInfo();
        expectNoLeak(normalized, secrets);

        const redacted = redactControlDetails({
          note: `embedded ${header} trailing`,
          upstream: [`upstream ${header} tail`],
        });
        expectNoLeak(redacted, secrets);
      }
    });

    it("keeps existing Basic and empty-username URL redaction behavior", () => {
      const basic = "Authorization: Basic dXNlcjpwYXNzd29yZA==";
      const dsn = "redis://:p4ssw0rd@cache.internal:6379/0";
      const redacted = redactControlDetails({ note: dsn, upstream: [basic] });
      expectNoLeak(redacted, ["p4ssw0rd", "dXNlcjpwYXNzd29yZA=="]);
      expect(redacted).toEqual({
        note: "redis://[redacted]@cache.internal:6379/0",
        upstream: ["[redacted]"],
      });
    });
  });

  describe("F3 URL credential authority redaction", () => {
    it("redacts multi-@ URL authorities through the last @ without leaking the password tail", () => {
      const url = "https://user:p@ss@host/db";
      const redacted = redactControlDetails({
        note: url,
        upstream: [`failed ${url}`],
      });
      expectNoLeak(redacted, ["user:p@ss", "p@ss", "ss@"]);
      expect(redacted).toEqual({
        note: "https://[redacted]@host/db",
        upstream: ["failed https://[redacted]@host/db"],
      });

      const info = new ControlError(
        "VALIDATION",
        `connect failed ${url}`
      ).toInfo();
      expectNoLeak(info, ["user:p@ss", "p@ss", "ss@"]);
      expect(info.message).toContain(
        "connect failed https://[redacted]@host/db"
      );
    });

    it("keeps the empty-username redis credential redaction", () => {
      const dsn = "redis://:p4ssw0rd@cache.internal:6379/0";
      const redacted = redactControlDetails({ note: dsn });
      expectNoLeak(redacted, ["p4ssw0rd"]);
      expect(redacted).toEqual({
        note: "redis://[redacted]@cache.internal:6379/0",
      });
    });
  });

  describe("F4 all-caps and vocabulary protected settings", () => {
    const protectedNames = [
      "AUTHSECRET",
      "RLSCONFIG",
      "TENANTIDVALUE",
      "ROWLEVELSECURITYENABLED",
      "apiKey",
      "token",
      "privateKey",
      "sessionCookie",
    ];
    const nonProtectedNames = [
      "theme",
      "workspace.name",
      "settings.theme",
      "notifications.email",
      "settings.set",
    ];

    it("treats all-caps and vocabulary names as protected keys", () => {
      for (const key of protectedNames) {
        expect(isProtectedSettingKey(key)).toBe(true);
      }
    });

    it("treats all-caps and vocabulary names as protected ops", () => {
      for (const op of protectedNames) {
        expect(isProtectedSettingOp(op)).toBe(true);
      }
    });

    it("denies all-caps protected ops under an allow-all policy", () => {
      for (const [surface, name] of [
        ["AUTHSECRET", "rotate"],
        ["RLSCONFIG", "mode"],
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

    it("leaves non-protected theme, workspace, notification and settings names unprotected", () => {
      for (const name of nonProtectedNames) {
        expect(isProtectedSettingKey(name)).toBe(false);
        expect(isProtectedSettingOp(name)).toBe(false);
      }
    });
  });

  describe("F9 deep and non-JSON manifest inputs", () => {
    function deeplyNested(depth: number): Record<string, unknown> {
      let current: Record<string, unknown> = { leaf: true };
      for (let level = 0; level < depth; level += 1) {
        current = { level, child: current };
      }
      return current;
    }

    function serverWith(extra: Record<string, unknown>): ControlServerDescriptor {
      return { ...server, ...extra } as unknown as ControlServerDescriptor;
    }

    function expectValidationErrorNotRange(fn: () => unknown): ControlError {
      let thrown: unknown;
      try {
        fn();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).not.toBeInstanceOf(RangeError);
      expect(thrown).toBeInstanceOf(ControlError);
      expect((thrown as ControlError).controlCode).toBe("VALIDATION");
      return thrown as ControlError;
    }

    it("throws ControlError VALIDATION for deeply nested non-circular server descriptors", () => {
      const deepServer = serverWith({
        extra: deeplyNested(3000),
      });
      const hashError = expectValidationErrorNotRange(() =>
        computeManifestRev({
          v: DCP_VERSION,
          server: deepServer,
          surfaces: [],
          limits: DEFAULT_CONTROL_LIMITS,
        })
      );
      expect(hashError.message).toContain("not JSON-serializable");

      const manifestError = expectValidationErrorNotRange(() =>
        buildControlManifest({ server: deepServer, surfaces: [] })
      );
      expect(manifestError.message).toContain("not JSON-serializable");
    });

    it("throws ControlError VALIDATION for bigint, function, and symbol property values", () => {
      const nonJsonValues: Array<[string, unknown]> = [
        ["bigint", 10n],
        ["function", () => 1],
        ["symbol", Symbol("secret")],
      ];

      for (const [label, value] of nonJsonValues) {
        const offendingServer = serverWith({ [label]: value });

        const hashError = expectValidationErrorNotRange(() =>
          computeManifestRev({
            v: DCP_VERSION,
            server: offendingServer,
            surfaces: [],
            limits: DEFAULT_CONTROL_LIMITS,
          })
        );
        expect(hashError.message).toContain("not JSON-serializable");

        const manifestError = expectValidationErrorNotRange(() =>
          buildControlManifest({ server: offendingServer, surfaces: [] })
        );
        expect(manifestError.message).toContain("not JSON-serializable");
      }
    });
  });
});
