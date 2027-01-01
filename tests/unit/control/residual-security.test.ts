import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  DEFAULT_CONTROL_LIMITS,
  buildControlManifest,
  createControlServerDescriptor,
  createPolicyEvaluator,
  evaluatePolicy,
  isProtectedSettingKey,
  isProtectedSettingOp,
  projectManifest,
  toControlError,
} from "../../../src/control";
import type {
  ControlEventDescriptor,
  ControlManifest,
  ControlOpDescriptor,
  ControlPolicy,
  ControlQueryDescriptor,
  ControlSurfaceDescriptor,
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
    policyRev: "pv_residual_all",
    profiles: [{ id: "all", allow: ["*"], deny: [] }],
  };
}

const server = createControlServerDescriptor({
  name: "control",
  plugin: "control",
  version: "1.0.0",
  deployment: "local",
});

function emptyArgs() {
  return {
    type: "object",
    properties: {},
    additionalProperties: false,
  };
}

function manifestWithSurface(
  surface: ControlSurfaceDescriptor
): ControlManifest {
  return {
    v: "dcp-1",
    server,
    manifestRev: `sha256:${"0".repeat(64)}`,
    policyRev: "pv_residual_all",
    generatedAt: "2024-01-01T00:00:00.000Z",
    limits: DEFAULT_CONTROL_LIMITS,
    surfaces: [surface],
  };
}

describe("residual control security regression fixes (SAA-6369 / SAA-6367)", () => {
  describe("F4 compound separators", () => {
    it("treats underscore-joined protected segments as protected keys", () => {
      for (const key of [
        "config_security",
        "app_security_mode",
        "tenant_id",
      ]) {
        expect(isProtectedSettingKey(key)).toBe(true);
      }
    });

    it("treats hyphen and underscore compound ops as protected", () => {
      for (const op of ["workspace-tenant.x", "workspace_tenant.x"]) {
        expect(isProtectedSettingOp(op)).toBe(true);
      }
    });

    it("denies underscore-compound protected surfaces under an allow-all policy", () => {
      const decision = evaluatePolicy(allowAllPolicy(), {
        principal: "user-1",
        channel: "tool",
        op: {
          surface: "workspace_tenant",
          name: "x",
          risk: "write",
          tier: "app",
        },
      });
      expect(decision).toMatchObject({
        allow: false,
        decision: "deny",
        reasonCode: "PROTECTED_SETTING",
        op: "workspace_tenant.x",
        surface: "workspace_tenant",
      });
    });
  });

  describe("F4 fullName consistency", () => {
    it("rejects an op target whose caller-supplied fullName disagrees with surface and name", () => {
      const error = expectControlError(
        () =>
          evaluatePolicy(allowAllPolicy(), {
            principal: "user-1",
            channel: "tool",
            op: {
              surface: "workspace",
              name: "x",
              fullName: "safe.op",
              risk: "write",
              tier: "app",
            },
          }),
        "VALIDATION"
      );
      expect(error.message).toContain("fullName");
    });

    it("accepts an op target whose fullName matches surface and name", () => {
      const decision = evaluatePolicy(allowAllPolicy(), {
        principal: "user-1",
        channel: "tool",
        op: {
          surface: "workspace",
          name: "x",
          fullName: "workspace.x",
          risk: "write",
          tier: "app",
        },
      });
      expect(decision).toMatchObject({
        allow: true,
        decision: "allow",
        reasonCode: "ALLOWED",
        op: "workspace.x",
        surface: "workspace",
      });
    });
  });

  describe("F5 provider-key and DSN redaction", () => {
    it("redacts Stripe-style provider keys from normalized error messages", () => {
      const info = toControlError(
        new Error("stripe failed sk_live_abcdef1234567890")
      ).toInfo();
      expect(info.message).not.toContain("sk_live_");
      expect(info.message).not.toContain("abcdef1234567890");
    });

    it("redacts DSN credentials from normalized error messages", () => {
      const info = toControlError(
        new Error("conn postgres://user:pass@host/db failed")
      ).toInfo();
      expect(info.message).not.toContain("user:pass");
      expect(info.message).not.toContain("pass@");
      expect(info.message).not.toContain("user");
    });
  });

  describe("F9 circular clones and prototype safety", () => {
    it("rejects a circular policy with VALIDATION when creating an evaluator", () => {
      const policy: Record<string, unknown> = { ...allowAllPolicy() };
      policy.self = policy;
      const error = expectControlError(
        () => createPolicyEvaluator(policy as unknown as ControlPolicy),
        "VALIDATION"
      );
      expect(error.message).toContain("JSON-serializable");
    });

    it("rejects circular op, query, and event descriptors at full detail", () => {
      const circularOp: Record<string, unknown> = {
        kind: "execute",
        risk: "read",
        tier: "read",
        version: 1,
        summary: "Circular op",
        args: emptyArgs(),
      };
      circularOp.self = circularOp;
      const opError = expectControlError(
        () =>
          projectManifest(
            manifestWithSurface({
              id: "demo",
              version: 1,
              ops: { run: circularOp as unknown as ControlOpDescriptor },
            }),
            { policy: allowAllPolicy(), detail: "full" }
          ),
        "VALIDATION"
      );
      expect(opError.message).toContain("op descriptor is not JSON-serializable");

      const circularQuery: Record<string, unknown> = {
        version: 1,
        summary: "Circular query",
      };
      circularQuery.self = circularQuery;
      const queryError = expectControlError(
        () =>
          projectManifest(
            manifestWithSurface({
              id: "demo",
              version: 1,
              queries: { list: circularQuery as unknown as ControlQueryDescriptor },
            }),
            { policy: allowAllPolicy(), detail: "full" }
          ),
        "VALIDATION"
      );
      expect(queryError.message).toContain(
        "query descriptor is not JSON-serializable"
      );

      const circularEvent: Record<string, unknown> = {
        version: 1,
        summary: "Circular event",
      };
      circularEvent.self = circularEvent;
      const eventError = expectControlError(
        () =>
          projectManifest(
            manifestWithSurface({
              id: "demo",
              version: 1,
              events: { changed: circularEvent as unknown as ControlEventDescriptor },
            }),
            { policy: allowAllPolicy(), detail: "full" }
          ),
        "VALIDATION"
      );
      expect(eventError.message).toContain(
        "event descriptor is not JSON-serializable"
      );
    });

    it("never pollutes Object.prototype from own __proto__ and constructor descriptor keys", () => {
      const protoKeys = ',"__proto__":{"polluted":"x"},"constructor":{"pollutedCtor":"y"}';
      const op = JSON.parse(
        `{"kind":"execute","risk":"read","tier":"read","version":1,"summary":"Proto op","args":{"type":"object","properties":{},"additionalProperties":false}${protoKeys}}`
      ) as ControlOpDescriptor;
      const query = JSON.parse(
        `{"version":1,"summary":"Proto query"${protoKeys}}`
      ) as ControlQueryDescriptor;
      const event = JSON.parse(
        `{"version":1,"summary":"Proto event"${protoKeys}}`
      ) as ControlEventDescriptor;

      const manifest = buildControlManifest({
        server,
        surfaces: [
          {
            id: "demo",
            version: 1,
            ops: { run: op },
            queries: { list: query },
            events: { changed: event },
          },
        ],
        policyRev: "pv_residual_all",
        generatedAt: "2024-01-01T00:00:00.000Z",
      });

      const projected = projectManifest(manifest, {
        policy: allowAllPolicy(),
        detail: "full",
      });
      const surface = projected.surfaces[0];
      const projectedOp = surface.ops?.run as unknown as Record<string, unknown>;
      const projectedQuery = surface.queries?.list as unknown as Record<
        string,
        unknown
      >;
      const projectedEvent = surface.events?.changed as unknown as Record<
        string,
        unknown
      >;

      expect(Object.getPrototypeOf(projectedOp)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(projectedQuery)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(projectedEvent)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(projectedOp, "__proto__")).toBe(
        true
      );
      expect(
        Object.prototype.hasOwnProperty.call(projectedOp, "constructor")
      ).toBe(true);

      const probe = {} as Record<string, unknown>;
      expect(probe.polluted).toBeUndefined();
      expect(probe.pollutedCtor).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(
        false
      );
      expect(
        Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedCtor")
      ).toBe(false);
      expect(Object.getPrototypeOf(Object.prototype)).toBeNull();
    });
  });
});
