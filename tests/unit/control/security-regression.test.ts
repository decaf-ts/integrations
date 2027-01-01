import { describe, it, expect, jest } from "@jest/globals";
import {
  ControlError,
  ControlEventBuffer,
  MAX_SUBSCRIPTION_BUFFER_SIZE,
  MAX_SUBSCRIPTION_TTL_MS,
  MemoryIdempotencyStore,
  createControlRegistry,
  createControlServerDescriptor,
  createDefaultPolicy,
  evaluatePolicy,
  executeBatch,
  executeIdempotent,
  fingerprintIdempotencyRequest,
  isProtectedSettingKey,
  isProtectedSettingOp,
  preflightBatch,
  projectResult,
  projectResultWithMeta,
  redactControlDetails,
  serializeResultBytes,
  toControlError,
  validateArgs,
  validateEnvelope,
} from "../../../src/control";
import type {
  ControlBatchEnvelope,
  ControlBatchPreflightDeps,
  ControlIdempotencyRecord,
  ControlJsonSchema,
  ControlOpDescriptor,
  ControlPolicy,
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

async function expectControlErrorAsync(
  promise: Promise<unknown>,
  code: string
): Promise<ControlError> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ControlError);
  expect((thrown as ControlError).controlCode).toBe(code);
  return thrown as ControlError;
}

function emptyArgs(): ControlJsonSchema {
  return {
    type: "object",
    properties: {},
    additionalProperties: false,
  };
}

function demoSurface(ops: Record<string, ControlOpDescriptor>): ControlSurfaceDescriptor {
  return {
    id: "demo",
    version: 1,
    tier: "read",
    ops,
  };
}

function opDescriptor(summary = "Summary"): ControlOpDescriptor {
  return {
    kind: "execute",
    risk: "read",
    tier: "read",
    version: 1,
    summary,
    args: emptyArgs(),
  };
}

function batchEnvelope(steps: unknown[], overrides: Record<string, unknown> = {}): ControlBatchEnvelope {
  return {
    v: "dcp-1",
    kind: "batch",
    steps: steps as ControlBatchEnvelope["steps"],
    ...overrides,
  } as ControlBatchEnvelope;
}

describe("control security regression fixes (SAA-6356 / SAA-6365)", () => {
  describe("F1 result prototype pollution", () => {
    it("rejects reserved property segments and never pollutes Object.prototype", () => {
      const payload = JSON.parse('{"ok":true,"__proto__":{"polluted":"x"}}');
      const error = expectControlError(
        () => projectResultWithMeta(payload, { fields: ["__proto__.polluted"] }),
        "VALIDATION"
      );
      expect(error.message).toContain("reserved property names");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(
        false
      );

      expectControlError(
        () => projectResultWithMeta(payload, { fields: ["constructor.x"] }),
        "VALIDATION"
      );
      expectControlError(
        () => projectResultWithMeta(payload, { fields: ["prototype.x"] }),
        "VALIDATION"
      );
      expect(projectResultWithMeta(payload, { fields: ["ok"] }).result).toEqual({
        ok: true,
      });
    });
  });

  describe("F2 schema own-property validation", () => {
    it("rejects undeclared properties named after Object.prototype members", () => {
      const schema: ControlJsonSchema = {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
        additionalProperties: false,
      };
      const payload = JSON.parse(
        '{"a":"x","constructor":{"evil":1},"toString":"y","__proto__":{"z":1}}'
      );
      const result = validateArgs(schema, payload);
      expect(result.valid).toBe(false);
      expect(result.ok).toBe(false);
      const byPath = Object.fromEntries(
        result.errors.map((issue) => [issue.path, issue.keyword])
      );
      expect(byPath["$.constructor"]).toBe("additionalProperties");
      expect(byPath["$.toString"]).toBe("additionalProperties");
      expect(byPath["$.__proto__"]).toBe("additionalProperties");
      expect(validateArgs(schema, { a: "x" }).valid).toBe(true);
    });

    it("does not treat inherited Object.prototype members as present for required", () => {
      const schema: ControlJsonSchema = {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["toString"],
        additionalProperties: false,
      };
      const result = validateArgs(schema, {});
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual({
        path: "$.toString",
        message: "missing required property toString",
        keyword: "required",
      });
    });
  });

  describe("F3 registry own lookups", () => {
    it("does not resolve inherited Object.prototype members as ops", () => {
      const registry = createControlRegistry({
        server: createControlServerDescriptor({ deployment: "local" }),
      });
      registry.registerSurface(demoSurface({ ok: opDescriptor("OK") }), {
        ops: { ok: () => "ok" },
      });
      expect(registry.getOp("demo", "ok")).toBeDefined();
      expect(registry.getOp("demo", "toString")).toBeUndefined();
      expect(registry.getOp("demo", "constructor")).toBeUndefined();
      expect(registry.getQuery("demo", "toString")).toBeUndefined();
      expect(registry.getEvent("demo", "constructor")).toBeUndefined();
    });

    it("reports UNKNOWN_OP for prototype-member op names during preflight", () => {
      const registry = createControlRegistry({
        server: createControlServerDescriptor({ deployment: "local" }),
      });
      registry.registerSurface(demoSurface({ ok: opDescriptor("OK") }), {
        ops: { ok: () => "ok" },
      });
      const result = preflightBatch(
        batchEnvelope([{ surface: "demo", op: "toString" }]),
        {
          registry,
          policy: createDefaultPolicy(),
          principal: "user-1",
        }
      );
      expect(result.ok).toBe(false);
      expect(result.executablePrefix).toBe(0);
      expect(result.error?.code).toBe("UNKNOWN_OP");
    });

    it("rejects unknown handler names matching Object.prototype members", () => {
      for (const name of ["toString", "constructor"]) {
        const registry = createControlRegistry({
          server: createControlServerDescriptor({ deployment: "local" }),
        });
        const handlers = {
          ops: {
            ok: () => "ok",
            [name]: () => "inherited",
          },
        };
        const error = expectControlError(
          () => registry.registerSurface(demoSurface({ ok: opDescriptor("OK") }), handlers),
          "VALIDATION"
        );
        expect(error.message).toContain(`unknown op ${name}`);
        expect(registry.hasSurface("demo")).toBe(false);
      }
    });
  });

  describe("F4 protected settings", () => {
    it("treats protected segments anywhere in op names and keys as protected", () => {
      for (const op of [
        "workspace.tenant",
        "workspace.approvals",
        "config.auth",
        "settings.security.set",
      ]) {
        expect(isProtectedSettingOp(op)).toBe(true);
      }
      expect(isProtectedSettingKey("config/security")).toBe(true);
    });

    it("denies workspace.tenant with PROTECTED_SETTING even under allow-all policies", () => {
      const allowAll: ControlPolicy = {
        policyRev: "pv_all",
        profiles: [{ id: "all", allow: ["*"], deny: [] }],
      };
      const decision = evaluatePolicy(allowAll, {
        principal: "user-1",
        channel: "tool",
        op: {
          surface: "workspace",
          name: "tenant",
          risk: "write",
          tier: "app",
        },
      });
      expect(decision).toMatchObject({
        allow: false,
        decision: "deny",
        reasonCode: "PROTECTED_SETTING",
        op: "workspace.tenant",
        surface: "workspace",
      });

      const explicitAllow: ControlPolicy = {
        policyRev: "pv_explicit",
        profiles: [
          {
            id: "explicit",
            allow: ["workspace.tenant", "tier:app", "*"],
            deny: [],
          },
        ],
      };
      expect(
        evaluatePolicy(explicitAllow, {
          principal: "user-1",
          channel: "tool",
          op: {
            surface: "workspace",
            name: "tenant",
            risk: "write",
            tier: "app",
          },
        }).reasonCode
      ).toBe("PROTECTED_SETTING");
    });
  });

  describe("F5 secret redaction", () => {
    it("redacts secret values in scalar fields, Bearer headers, URLs and arrays", () => {
      const redacted = redactControlDetails({
        url: "https://api.example/x?token=SECRET123",
        header: "Bearer sk-SECRET",
        message: "password=hunter2",
        list: ["Bearer sk-SECRET", "token=SECRET123"],
      });
      expect(redacted).toBeDefined();
      const serialized = JSON.stringify(redacted);
      for (const secret of ["SECRET123", "sk-SECRET", "hunter2"]) {
        expect(serialized).not.toContain(secret);
      }
      expect(redacted).toEqual({
        url: "https://api.example/x?[redacted]",
        header: "[redacted]",
        message: "[redacted]",
        list: ["[redacted]", "[redacted]"],
      });
    });

    it("redacts secret values in normalized error messages and error details", () => {
      const wrapped = toControlError(new Error("password=hunter2"));
      expect(wrapped).toBeInstanceOf(ControlError);
      expect(wrapped.message).not.toContain("hunter2");

      const error = new ControlError("VALIDATION", "bad request", {
        details: {
          token: "SECRET123",
          header: "Bearer sk-SECRET",
          nested: { password: "hunter2" },
          url: "https://api.example/x?token=SECRET123",
        },
      });
      const serializedDetails = JSON.stringify(error.details);
      for (const secret of ["SECRET123", "sk-SECRET", "hunter2"]) {
        expect(serializedDetails).not.toContain(secret);
      }
      expect(error.details?.token).toBe("[redacted]");
      expect(error.details?.header).toBe("[redacted]");
      expect(error.details?.nested).toEqual({ password: "[redacted]" });
    });
  });

  describe("F6 subscription and timeout bounds", () => {
    it("exports subscription buffer and TTL bounds", () => {
      expect(MAX_SUBSCRIPTION_BUFFER_SIZE).toBe(1024);
      expect(MAX_SUBSCRIPTION_TTL_MS).toBe(3600000);
      const buffer = new ControlEventBuffer({
        bufferSize: MAX_SUBSCRIPTION_BUFFER_SIZE,
        ttlMs: MAX_SUBSCRIPTION_TTL_MS,
      });
      expect(buffer.bufferLimit).toBe(1024);
      expect(buffer.ttl).toBe(3600000);
    });

    it("rejects invalid subscribe selectors, oversized subscription bounds and non-wait timeouts", () => {
      const badSelector = validateEnvelope({
        v: "dcp-1",
        kind: "subscribe",
        subscribe: "yes",
      });
      expect(badSelector.valid).toBe(false);
      expect(badSelector.issues.some((issue) => issue.path === "$.subscribe")).toBe(
        true
      );

      const oversized = validateEnvelope({
        v: "dcp-1",
        kind: "subscribe",
        surface: "demo",
        event: "changed",
        ttlMs: Number.MAX_SAFE_INTEGER,
        bufferSize: 999999999999,
      });
      expect(oversized.valid).toBe(false);
      const oversizedPaths = oversized.issues.map((issue) => issue.path);
      expect(oversizedPaths).toEqual(
        expect.arrayContaining(["$.ttlMs", "$.bufferSize"])
      );

      const executeTimeout = validateEnvelope({
        v: "dcp-1",
        kind: "execute",
        surface: "demo",
        op: "ok",
        timeoutMs: 999999999991,
      });
      expect(executeTimeout.valid).toBe(false);
      expect(executeTimeout.issues.map((issue) => issue.path)).toContain(
        "$.timeoutMs"
      );
      expect(
        validateEnvelope({
          v: "dcp-1",
          kind: "execute",
          surface: "demo",
          op: "ok",
          timeoutMs: 120000,
        }).valid
      ).toBe(true);
    });

    it("rejects oversized ControlEventBuffer constructor options", () => {
      expectControlError(
        () => new ControlEventBuffer({ bufferSize: 999999999999 }),
        "VALIDATION"
      );
      expectControlError(
        () => new ControlEventBuffer({ ttlMs: Number.MAX_SAFE_INTEGER }),
        "VALIDATION"
      );
      expectControlError(
        () => new ControlEventBuffer({ bufferSize: MAX_SUBSCRIPTION_BUFFER_SIZE + 1 }),
        "VALIDATION"
      );
      expectControlError(
        () => new ControlEventBuffer({ ttlMs: MAX_SUBSCRIPTION_TTL_MS + 1 }),
        "VALIDATION"
      );
    });
  });

  describe("F7 idempotency", () => {
    it("requires a request or fingerprint for fresh executions", async () => {
      const store = new MemoryIdempotencyStore();
      const execute = jest.fn(async () => "ok");
      const error = await expectControlErrorAsync(
        executeIdempotent({ key: "fresh-no-fp", store, execute }),
        "VALIDATION"
      );
      expect(error.message).toContain("request or fingerprint");
      expect(execute).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });

    it("refuses stored records with an empty fingerprint instead of replaying", async () => {
      const store = new MemoryIdempotencyStore();
      store.set("stored-empty", {
        key: "stored-empty",
        fingerprint: "",
        status: "completed",
        createdAt: 1,
        completedAt: 2,
        result: "legacy",
      });
      const execute = jest.fn(async () => "new");
      const error = await expectControlErrorAsync(
        executeIdempotent({
          key: "stored-empty",
          store,
          request: { surface: "items", op: "create", args: {} },
          execute,
        }),
        "CONFLICT"
      );
      expect(error.message).toContain("fingerprint");
      expect(execute).not.toHaveBeenCalled();
    });

    it("allows retrying an existing failed record with the same request", async () => {
      const store = new MemoryIdempotencyStore();
      const request = {
        surface: "items",
        op: "create",
        args: { name: "a" },
      };
      store.set("failed-key", {
        key: "failed-key",
        fingerprint: fingerprintIdempotencyRequest(request),
        status: "failed",
        createdAt: 1,
        completedAt: 2,
        error: { code: "INTERNAL", message: "boom" },
      });
      const execute = jest.fn(async () => ({ retried: true }));
      const result = await executeIdempotent({
        key: "failed-key",
        store,
        request,
        execute,
      });
      expect(result.replayed).toBe(false);
      expect(result.result).toEqual({ retried: true });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store.get("failed-key")).toMatchObject({
        status: "completed",
        result: { retried: true },
      });
    });

    it("rejects an existing pending record with CONFLICT in progress", async () => {
      const store = new MemoryIdempotencyStore();
      const request = {
        surface: "items",
        op: "create",
        args: { name: "a" },
      };
      store.set("pending-key", {
        key: "pending-key",
        fingerprint: fingerprintIdempotencyRequest(request),
        status: "pending",
        createdAt: 1,
      });
      const execute = jest.fn(async () => "never");
      const error = await expectControlErrorAsync(
        executeIdempotent({ key: "pending-key", store, request, execute }),
        "CONFLICT"
      );
      expect(error.message).toContain("in progress");
      expect(execute).not.toHaveBeenCalled();
    });

    it("reserves atomically: false for pending/completed, true for absent/failed", () => {
      const store = new MemoryIdempotencyStore();
      const base: ControlIdempotencyRecord = {
        key: "reserve-key",
        fingerprint: "fp",
        status: "pending",
        createdAt: 1,
      };
      expect(store.reserve("reserve-key", base)).toBe(true);
      expect(
        store.reserve("reserve-key", {
          ...base,
          status: "completed",
          completedAt: 2,
          result: "done",
        })
      ).toBe(false);
      expect(store.get("reserve-key")?.status).toBe("pending");

      store.set("reserve-key", {
        ...base,
        status: "completed",
        completedAt: 2,
        result: "done",
      });
      expect(store.reserve("reserve-key", base)).toBe(false);
      expect(store.get("reserve-key")?.status).toBe("completed");

      store.set("reserve-key", {
        ...base,
        status: "failed",
        completedAt: 2,
        error: { code: "INTERNAL", message: "boom" },
      });
      expect(store.reserve("reserve-key", { ...base, createdAt: 3 })).toBe(true);
      expect(store.get("reserve-key")).toMatchObject({
        status: "pending",
        createdAt: 3,
      });
    });
  });

  describe("F8 batch envelope, projection, idempotency, revision and timeout", () => {
    function createBatchFixture() {
      const calls: string[] = [];
      let count = 0;
      const registry = createControlRegistry({
        server: createControlServerDescriptor({ deployment: "local" }),
      });
      registry.registerSurface(
        demoSurface({
          ok: opDescriptor("OK"),
          echo: opDescriptor("Echo"),
          hang: opDescriptor("Hang"),
          big: opDescriptor("Big"),
        }),
        {
          ops: {
            ok: () => {
              count += 1;
              calls.push("ok");
              return { id: 1, name: "x", extra: true };
            },
            echo: () => ({ id: 1, name: "x", extra: true }),
            hang: () => new Promise(() => undefined),
            big: () =>
              Array.from({ length: 20 }, (_, index) => ({
                id: index,
                label: `item-${index}`,
              })),
          },
        }
      );
      return {
        registry,
        calls,
        get count() {
          return count;
        },
      };
    }

    type BatchFixture = ReturnType<typeof createBatchFixture>;

    function depsFor(
      fixture: BatchFixture,
      overrides: Partial<ControlBatchPreflightDeps> = {}
    ): ControlBatchPreflightDeps {
      return {
        registry: fixture.registry,
        policy: createDefaultPolicy(),
        principal: "user-1",
        ...overrides,
      };
    }

    it("rejects invalid batch envelopes as controlled error results", async () => {
      const fixture = createBatchFixture();
      const missingVersion = await executeBatch(
        { kind: "batch", steps: [{ surface: "demo", op: "ok" }] } as unknown as ControlBatchEnvelope,
        depsFor(fixture)
      );
      expect(missingVersion.ok).toBe(false);
      expect(missingVersion.completed).toBe(0);
      expect(missingVersion.error?.code).toBe("VALIDATION");
      expect(fixture.count).toBe(0);

      const invalidVersion = await executeBatch(
        {
          v: "dcp-2",
          kind: "batch",
          steps: [{ surface: "demo", op: "ok" }],
        } as unknown as ControlBatchEnvelope,
        depsFor(fixture)
      );
      expect(invalidVersion.ok).toBe(false);
      expect(invalidVersion.completed).toBe(0);
      expect(invalidVersion.error?.code).toBe("VERSION_UNSUPPORTED");
      expect(fixture.count).toBe(0);

      const schemaIssue = await executeBatch(
        batchEnvelope([
          { surface: "demo", op: "ok", return: { view: "bogus" } },
        ]),
        depsFor(fixture)
      );
      expect(schemaIssue.ok).toBe(false);
      expect(schemaIssue.completed).toBe(0);
      expect(schemaIssue.error?.code).toBe("VALIDATION");
      expect(fixture.count).toBe(0);
    });

    it("enforces step expect.rev through resolveRevision before invoking the handler", async () => {
      const fixture = createBatchFixture();
      const stale = await executeBatch(
        batchEnvelope([
          {
            surface: "demo",
            op: "ok",
            target: "t-1",
            expect: { rev: 1 },
          },
        ]),
        depsFor(fixture, { resolveRevision: async () => 2 })
      );
      expect(stale.ok).toBe(false);
      expect(stale.error?.code).toBe("STALE_REVISION");
      expect(fixture.count).toBe(0);
      expect(fixture.calls).toEqual([]);

      const resolveRevision = jest.fn(async () => 2);
      const fresh = await executeBatch(
        batchEnvelope([
          {
            surface: "demo",
            op: "ok",
            target: "t-1",
            expect: { rev: 2 },
          },
        ]),
        depsFor(fixture, { resolveRevision })
      );
      expect(fresh.ok).toBe(true);
      expect(fresh.results).toEqual([{ id: 1, name: "x", extra: true }]);
      expect(fixture.count).toBe(1);
      expect(resolveRevision).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "demo",
          op: "ok",
          kind: "op",
          target: "t-1",
          stepIndex: 0,
        })
      );
    });

    it("fails preflight closed for expect without resolver and idem without store", () => {
      const fixture = createBatchFixture();
      const expectResult = preflightBatch(
        batchEnvelope([
          { surface: "demo", op: "ok", expect: { rev: 1 } },
        ]),
        depsFor(fixture)
      );
      expect(expectResult.ok).toBe(false);
      expect(expectResult.executablePrefix).toBe(0);
      expect(expectResult.error?.code).toBe("CAPABILITY_UNAVAILABLE");
      expect(expectResult.error?.details).toMatchObject({
        reason: "REVISION_RESOLVER_UNAVAILABLE",
      });

      const idemResult = preflightBatch(
        batchEnvelope([{ surface: "demo", op: "ok", idem: "idem-step-1" }]),
        depsFor(fixture)
      );
      expect(idemResult.ok).toBe(false);
      expect(idemResult.executablePrefix).toBe(0);
      expect(idemResult.error?.code).toBe("CAPABILITY_UNAVAILABLE");
      expect(idemResult.error?.details).toMatchObject({
        reason: "IDEMPOTENCY_STORE_UNAVAILABLE",
      });
    });

    it("applies step return view/fields projection and maxResultBytes", async () => {
      const fixture = createBatchFixture();
      const projected = await executeBatch(
        batchEnvelope([
          {
            surface: "demo",
            op: "echo",
            return: { view: "compact", fields: ["id"] },
          },
        ]),
        depsFor(fixture)
      );
      expect(projected.ok).toBe(true);
      expect(projected.results).toEqual([{ id: 1 }]);

      const limited = await executeBatch(
        batchEnvelope([
          { surface: "demo", op: "big", return: { view: "full" } },
        ]),
        depsFor(fixture, { limits: { maxResultBytes: 60 } })
      );
      expect(limited.ok).toBe(true);
      const result = limited.results[0] as unknown[];
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeLessThan(20);
      expect(serializeResultBytes(result)).toBeLessThanOrEqual(60);
    });

    it("reuses the idempotency store so a retried batch step does not re-execute", async () => {
      const fixture = createBatchFixture();
      const store = new MemoryIdempotencyStore();
      const deps = depsFor(fixture, { idempotencyStore: store });
      const envelope = batchEnvelope([
        {
          surface: "demo",
          op: "ok",
          idem: "batch-idem-1",
          return: { fields: ["id"] },
        },
      ]);
      const first = await executeBatch(envelope, deps);
      expect(first.ok).toBe(true);
      expect(first.results).toEqual([{ id: 1 }]);
      expect(fixture.count).toBe(1);

      const second = await executeBatch(envelope, deps);
      expect(second.ok).toBe(true);
      expect(second.results).toEqual([{ id: 1 }]);
      expect(fixture.count).toBe(1);
      expect(store.get("batch-idem-1")?.status).toBe("completed");
    });

    it("returns TIMEOUT when a step exceeds timeoutMs", async () => {
      const fixture = createBatchFixture();
      const result = await executeBatch(
        batchEnvelope([
          { surface: "demo", op: "hang", timeoutMs: 15 },
        ]),
        depsFor(fixture)
      );
      expect(result.ok).toBe(false);
      expect(result.completed).toBe(0);
      expect(result.error?.code).toBe("TIMEOUT");
      expect(result.error?.message).toContain("timed out");
    });
  });

  describe("F9 serialization errors", () => {
    it("converts full-view bigint and circular serialization failures into ControlError", () => {
      const bigintError = expectControlError(
        () => projectResult({ n: 2n }, { view: "full" }),
        "VALIDATION"
      );
      expect(bigintError.message).toContain("not JSON-serializable");

      const circular: Record<string, unknown> = { name: "node" };
      circular.self = circular;
      const circularError = expectControlError(
        () => projectResult(circular, { view: "full" }),
        "VALIDATION"
      );
      expect(circularError.message).toContain("not JSON-serializable");
    });

    it("keeps compact view pruning of bigint and circular values", () => {
      expect(projectResult({ n: 2n })).toEqual({ n: "2" });
      const circular: Record<string, unknown> = { name: "node" };
      circular.self = circular;
      expect(projectResult(circular)).toEqual({
        name: "node",
        self: "[circular]",
      });
    });
  });
});
