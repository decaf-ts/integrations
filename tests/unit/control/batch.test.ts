import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  assertSurfaceAvailable,
  checkSurfaceAvailability,
  controlError,
  createApprovalBinding,
  createControlRegistry,
  createControlServerDescriptor,
  createDefaultPolicy,
  executeBatch,
  preflightBatch,
  requiresHumanApproval,
} from "../../../src/control";
import type {
  ControlBatchEnvelope,
  ControlBatchPreflightDeps,
  ControlExecutionContext,
  ControlOpDescriptor,
  ControlSurfaceDescriptor,
} from "../../../src/control";

const emptyArgs = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const createArgs = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
};

function opDescriptor(
  overrides: Partial<ControlOpDescriptor> = {}
): ControlOpDescriptor {
  return {
    kind: "execute",
    risk: "read",
    tier: "read",
    version: 1,
    summary: "Summary",
    args: emptyArgs,
    ...overrides,
  };
}

function createFixture() {
  const calls: string[] = [];
  let lastContext: ControlExecutionContext | undefined;
  const registry = createControlRegistry({
    server: createControlServerDescriptor({ deployment: "local" }),
  });
  registry.registerSurface(
    {
      id: "items",
      version: 1,
      tier: "read",
      ops: {
        create: opDescriptor({
          risk: "write",
          tier: "app",
          summary: "Create item",
          args: createArgs,
        }),
        delete: opDescriptor({
          risk: "guarded",
          tier: "app",
          summary: "Delete item",
        }),
        install: opDescriptor({
          risk: "os",
          tier: "app",
          summary: "Install item",
        }),
        approve: opDescriptor({
          risk: "read",
          tier: "app",
          summary: "Approve item",
          requiresApproval: true,
        }),
        admin: opDescriptor({
          risk: "admin",
          tier: "admin",
          summary: "Administer items",
        }),
        open: opDescriptor(),
        fail: opDescriptor(),
        failControl: opDescriptor(),
      },
      queries: {
        list: {
          version: 1,
          summary: "List items",
          args: {
            type: "object",
            properties: { limit: { type: "integer", minimum: 1 } },
            additionalProperties: false,
          },
        },
      },
    },
    {
      ops: {
        create: (args, context) => {
          calls.push(`create:${String(args.name)}`);
          lastContext = context;
          return { created: args.name };
        },
        delete: () => {
          calls.push("delete");
          return "deleted";
        },
        install: () => {
          calls.push("install");
          return "installed";
        },
        approve: () => {
          calls.push("approve");
          return "approved";
        },
        admin: () => {
          calls.push("admin");
          return "admin";
        },
        open: () => {
          calls.push("open");
          return "open";
        },
        fail: () => {
          calls.push("fail");
          throw new Error("boom");
        },
        failControl: () => {
          calls.push("failControl");
          throw controlError("NOT_FOUND", "missing item");
        },
      },
      queries: {
        list: (args) => {
          calls.push("list");
          return { items: [], args };
        },
      },
    }
  );
  registry.registerSurface(
    {
      id: "local-tools",
      version: 1,
      tier: "read",
      localDeploymentOnly: true,
      ops: { run: opDescriptor() },
    },
    { ops: { run: () => "ran" } }
  );
  registry.registerSurface(
    {
      id: "desktop",
      version: 1,
      tier: "read",
      requiresDesktopSession: true,
      ops: { launch: opDescriptor() },
    },
    { ops: { launch: () => "launched" } }
  );
  return {
    registry,
    calls,
    get lastContext() {
      return lastContext;
    },
  };
}

type Fixture = ReturnType<typeof createFixture>;

function depsFor(
  fixture: Fixture,
  overrides: Partial<ControlBatchPreflightDeps> = {}
): ControlBatchPreflightDeps {
  return {
    registry: fixture.registry,
    policy: createDefaultPolicy(),
    principal: "user-1",
    ...overrides,
  };
}

function batchEnvelope(
  steps: unknown[],
  overrides: Record<string, unknown> = {}
): ControlBatchEnvelope {
  return {
    v: "dcp-1",
    kind: "batch",
    steps: steps as ControlBatchEnvelope["steps"],
    ...overrides,
  } as ControlBatchEnvelope;
}

describe("batch preflight and execution", () => {
  it("identifies operations that need human approval", () => {
    expect(requiresHumanApproval(undefined)).toBe(false);
    expect(requiresHumanApproval(opDescriptor())).toBe(false);
    expect(requiresHumanApproval(opDescriptor({ risk: "guarded" }))).toBe(true);
    expect(requiresHumanApproval(opDescriptor({ risk: "os" }))).toBe(true);
    expect(
      requiresHumanApproval(opDescriptor({ requiresApproval: true }))
    ).toBe(true);
  });

  it("preflights valid op and query steps in order", () => {
    const fixture = createFixture();
    const result = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", query: "list", args: { limit: 2 } },
      ]),
      depsFor(fixture)
    );
    expect(result).toMatchObject({
      ok: true,
      executablePrefix: 2,
      atomic: false,
      atomicSupported: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]).toMatchObject({
      index: 0,
      surface: "items",
      op: "create",
      kind: "op",
      valid: true,
      allowed: true,
      requiresApproval: false,
    });
    expect(result.steps[0].descriptor).toBeDefined();
    expect(result.steps[0].handler).toBeDefined();
    expect(result.steps[0].decision).toMatchObject({
      allow: true,
      reasonCode: "ALLOWED",
    });
    expect(result.steps[1]).toMatchObject({
      index: 1,
      surface: "items",
      op: "list",
      kind: "query",
      valid: true,
      allowed: true,
      requiresApproval: false,
    });
  });

  it("validates preflight dependencies and request-level fields", () => {
    const fixture = createFixture();
    expect(() =>
      preflightBatch(batchEnvelope([]), null as unknown as ControlBatchPreflightDeps)
    ).toThrow(ControlError);
    expect(() =>
      preflightBatch(batchEnvelope([]), {
        registry: fixture.registry,
      } as unknown as ControlBatchPreflightDeps)
    ).toThrow(ControlError);

    const invalidRequests: Array<[unknown, string]> = [
      [null, "VALIDATION"],
      [[], "VALIDATION"],
      [{ v: "dcp-2", steps: [] }, "VERSION_UNSUPPORTED"],
      [{ v: "dcp-1", atomic: "yes", steps: [] }, "VALIDATION"],
      [{ v: "dcp-1", stopOnError: "no", steps: [] }, "VALIDATION"],
      [{ v: "dcp-1", steps: [] }, "VALIDATION"],
      [{ v: "dcp-1", steps: "nope" }, "VALIDATION"],
    ];
    for (const [request, code] of invalidRequests) {
      const result = preflightBatch(
        request as Parameters<typeof preflightBatch>[0],
        depsFor(fixture)
      );
      expect(result.ok).toBe(false);
      expect(result.executablePrefix).toBe(0);
      expect(result.error?.code).toBe(code);
    }

    const tooMany = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "open" },
        { surface: "items", op: "open" },
        { surface: "items", op: "open" },
      ]),
      depsFor(fixture, { limits: { maxBatchSteps: 2 } })
    );
    expect(tooMany.ok).toBe(false);
    expect(tooMany.executablePrefix).toBe(0);
    expect(tooMany.error).toMatchObject({
      code: "VALIDATION",
      details: { steps: 3, maxBatchSteps: 2 },
    });
  });

  it("validates unknown surfaces/ops/queries and step schema errors", () => {
    const fixture = createFixture();
    const cases: Array<[unknown, string, number]> = [
      ["not-an-object", "VALIDATION", 0],
      [{ surface: "items", op: "open", query: "list" }, "VALIDATION", 0],
      [{}, "VALIDATION", 0],
      [{ op: "open" }, "VALIDATION", 0],
      [{ surface: "items", op: " " }, "VALIDATION", 0],
      [{ surface: "missing", op: "open" }, "UNKNOWN_SURFACE", 0],
      [{ surface: "items", op: "missing" }, "UNKNOWN_OP", 0],
      [{ surface: "items", query: "missing" }, "UNKNOWN_QUERY", 0],
      [{ surface: "items", op: "open", args: [] }, "VALIDATION", 0],
      [{ surface: "items", op: "open", args: null }, "VALIDATION", 0],
      [{ surface: "items", op: "create", args: {} }, "VALIDATION", 0],
      [
        { surface: "items", op: "create", args: { name: "a", extra: true } },
        "VALIDATION",
        0,
      ],
      [{ surface: "items", query: "list", args: { limit: 0 } }, "VALIDATION", 0],
    ];
    for (const [step, code, index] of cases) {
      const result = preflightBatch(batchEnvelope([step]), depsFor(fixture));
      expect(result.ok).toBe(false);
      expect(result.executablePrefix).toBe(0);
      expect(result.stopAtIndex).toBe(index);
      expect(result.error?.code).toBe(code);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].valid).toBe(false);
    }

    const laterInvalid = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "open" },
        { surface: "items", op: "create", args: {} },
      ]),
      depsFor(fixture)
    );
    expect(laterInvalid.ok).toBe(false);
    expect(laterInvalid.executablePrefix).toBe(0);
    expect(laterInvalid.stopAtIndex).toBe(1);
    expect(laterInvalid.error?.code).toBe("VALIDATION");
    expect(laterInvalid.steps[0].valid).toBe(true);
    expect(laterInvalid.steps[1].error?.code).toBe("VALIDATION");
  });

  it("refuses the whole batch for policy-denied steps", () => {
    const fixture = createFixture();
    const denied = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "open" },
        { surface: "items", op: "admin" },
      ]),
      depsFor(fixture)
    );
    expect(denied.ok).toBe(false);
    expect(denied.executablePrefix).toBe(0);
    expect(denied.stopAtIndex).toBe(1);
    expect(denied.error).toMatchObject({
      code: "POLICY_DENIED",
      details: {
        stepIndex: 1,
        reasonCode: "EXPLICIT_DENY",
      },
    });
    expect(denied.steps[1]).toMatchObject({
      valid: false,
      allowed: false,
      decision: { allow: false, reasonCode: "EXPLICIT_DENY" },
    });

    const defaultDeny = preflightBatch(
      batchEnvelope([{ surface: "items", op: "open" }]),
      depsFor(fixture, { policy: createDefaultPolicy({ allow: [] }) })
    );
    expect(defaultDeny.ok).toBe(false);
    expect(defaultDeny.executablePrefix).toBe(0);
    expect(defaultDeny.error?.code).toBe("POLICY_DENIED");
    expect(defaultDeny.steps[0].decision?.reasonCode).toBe("NOT_ALLOWED");
  });

  it("stops at guarded/os/approval-required steps with APPROVAL_REQUIRED", () => {
    const fixture = createFixture();
    const guarded = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "delete" },
      ]),
      depsFor(fixture)
    );
    expect(guarded).toMatchObject({
      ok: false,
      executablePrefix: 1,
      stopAtIndex: 1,
      approvalRequired: {
        stepIndex: 1,
        surface: "items",
        op: "delete",
        risk: "guarded",
        policyRev: "pv_1",
      },
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(guarded.steps[0]).toMatchObject({ valid: true, requiresApproval: false });
    expect(guarded.steps[1]).toMatchObject({
      valid: true,
      requiresApproval: true,
    });

    const osStep = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "install" },
      ]),
      depsFor(fixture)
    );
    expect(osStep.ok).toBe(false);
    expect(osStep.error?.code).toBe("APPROVAL_REQUIRED");
    expect(osStep.approvalRequired).toMatchObject({
      stepIndex: 1,
      op: "install",
      risk: "os",
    });
    expect(osStep.executablePrefix).toBe(1);

    const flagged = preflightBatch(
      batchEnvelope([{ surface: "items", op: "approve" }]),
      depsFor(fixture)
    );
    expect(flagged.ok).toBe(false);
    expect(flagged.error?.code).toBe("APPROVAL_REQUIRED");
    expect(flagged.approvalRequired).toMatchObject({
      stepIndex: 0,
      op: "approve",
      risk: "read",
    });
    expect(flagged.executablePrefix).toBe(0);
    expect(flagged.stopAtIndex).toBe(0);
  });

  it("preflights every step before executing any handler", async () => {
    const fixture = createFixture();
    const guardedAfterInvalid = preflightBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "create", args: {} },
        { surface: "items", op: "delete" },
      ]),
      depsFor(fixture)
    );
    expect(guardedAfterInvalid.ok).toBe(false);
    expect(guardedAfterInvalid.executablePrefix).toBe(0);
    expect(guardedAfterInvalid.stopAtIndex).toBe(1);
    expect(guardedAfterInvalid.error?.code).toBe("VALIDATION");
    expect(guardedAfterInvalid.approvalRequired).toMatchObject({
      stepIndex: 2,
      op: "delete",
    });

    const invalidThenValid = await executeBatch(
      batchEnvelope([
        { surface: "items", op: "open" },
        { surface: "items", op: "open" },
      ]),
      depsFor(fixture, {
        policy: createDefaultPolicy({ allow: ["item"] }),
      })
    );
    expect(invalidThenValid.ok).toBe(false);
    expect(invalidThenValid.error?.code).toBe("POLICY_DENIED");
    expect(fixture.calls).toEqual([]);

    const guardedAfterValid = await executeBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "create", args: {} },
      ]),
      depsFor(fixture)
    );
    expect(guardedAfterValid.ok).toBe(false);
    expect(guardedAfterValid.results).toEqual([]);
    expect(guardedAfterValid.completed).toBe(0);
    expect(guardedAfterValid.partial).toBe(false);
    expect(fixture.calls).toEqual([]);
  });

  it("rejects atomic spans when providers do not support them", async () => {
    const fixture = createFixture();
    const request = batchEnvelope(
      [
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", query: "list" },
      ],
      { atomic: true }
    );
    const unsupported = preflightBatch(request, depsFor(fixture));
    expect(unsupported.ok).toBe(false);
    expect(unsupported.atomic).toBe(true);
    expect(unsupported.atomicSupported).toBe(false);
    expect(unsupported.executablePrefix).toBe(0);
    expect(unsupported.error).toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
      details: { reason: "UNSUPPORTED_ATOMIC_SPAN" },
    });

    const executed = await executeBatch(request, depsFor(fixture));
    expect(executed.ok).toBe(false);
    expect(executed.results).toEqual([]);
    expect(executed.completed).toBe(0);
    expect(executed.partial).toBe(false);
    expect(executed.error?.code).toBe("CAPABILITY_UNAVAILABLE");
    expect(fixture.calls).toEqual([]);

    const supported = preflightBatch(
      request,
      depsFor(fixture, { supportsAtomic: true })
    );
    expect(supported.ok).toBe(true);
    expect(supported.atomic).toBe(true);
    expect(supported.atomicSupported).toBe(true);
    expect(supported.executablePrefix).toBe(2);

    const predicateTrue = preflightBatch(
      request,
      depsFor(fixture, { supportsAtomic: () => true })
    );
    expect(predicateTrue.ok).toBe(true);
    const predicateFalse = preflightBatch(
      request,
      depsFor(fixture, { supportsAtomic: () => false })
    );
    expect(predicateFalse.error?.code).toBe("CAPABILITY_UNAVAILABLE");
    const predicateThrows = preflightBatch(
      request,
      depsFor(fixture, {
        supportsAtomic: () => {
          throw new Error("provider unavailable");
        },
      })
    );
    expect(predicateThrows.error?.code).toBe("CAPABILITY_UNAVAILABLE");

    const singleAtomic = preflightBatch(
      batchEnvelope([{ surface: "items", op: "open" }], { atomic: true }),
      depsFor(fixture)
    );
    expect(singleAtomic.ok).toBe(true);
    expect(singleAtomic.atomic).toBe(true);
    expect(singleAtomic.atomicSupported).toBe(true);
  });

  it("enforces local deployment and desktop session gates", () => {
    const fixture = createFixture();
    const localDenied = preflightBatch(
      batchEnvelope([{ surface: "local-tools", op: "run" }]),
      depsFor(fixture, { availability: { deployment: "cloud" } })
    );
    expect(localDenied.ok).toBe(false);
    expect(localDenied.executablePrefix).toBe(0);
    expect(localDenied.error?.code).toBe("LOCAL_DEPLOYMENT_REQUIRED");

    const localDeniedDefault = preflightBatch(
      batchEnvelope([{ surface: "local-tools", op: "run" }]),
      depsFor(fixture)
    );
    expect(localDeniedDefault.error?.code).toBe("LOCAL_DEPLOYMENT_REQUIRED");

    const localAllowed = preflightBatch(
      batchEnvelope([{ surface: "local-tools", op: "run" }]),
      depsFor(fixture, { availability: { deployment: "local" } })
    );
    expect(localAllowed.ok).toBe(true);

    const desktopDenied = preflightBatch(
      batchEnvelope([{ surface: "desktop", op: "launch" }]),
      depsFor(fixture)
    );
    expect(desktopDenied.ok).toBe(false);
    expect(desktopDenied.executablePrefix).toBe(0);
    expect(desktopDenied.error?.code).toBe("DESKTOP_SESSION_REQUIRED");

    const desktopAllowed = preflightBatch(
      batchEnvelope([{ surface: "desktop", op: "launch" }]),
      depsFor(fixture, { availability: { desktopSession: true } })
    );
    expect(desktopAllowed.ok).toBe(true);

    const localSurface: ControlSurfaceDescriptor = {
      id: "local",
      version: 1,
      localDeploymentOnly: true,
    };
    expect(
      checkSurfaceAvailability(localSurface, { deployment: "cloud" })
    ).toMatchObject({ code: "LOCAL_DEPLOYMENT_REQUIRED" });
    expect(
      checkSurfaceAvailability(localSurface, { deployment: "local" })
    ).toBeUndefined();

    const desktopSurface: ControlSurfaceDescriptor = {
      id: "desktop",
      version: 1,
      requiresDesktopSession: true,
    };
    expect(checkSurfaceAvailability(desktopSurface, {})).toMatchObject({
      code: "DESKTOP_SESSION_REQUIRED",
    });
    expect(
      checkSurfaceAvailability(desktopSurface, { desktopSession: true })
    ).toBeUndefined();

    const desktopLocal: ControlSurfaceDescriptor = {
      id: "desktop",
      version: 1,
      localDeploymentOnly: true,
    };
    expect(
      checkSurfaceAvailability(desktopLocal, { deployment: "local" })
    ).toMatchObject({ code: "DESKTOP_SESSION_REQUIRED" });
    expect(
      checkSurfaceAvailability(desktopLocal, {
        deployment: "local",
        desktopSession: true,
      })
    ).toBeUndefined();

    expect(() => assertSurfaceAvailable(localSurface, { deployment: "cloud" })).toThrow(
      ControlError
    );
    let thrown: unknown;
    try {
      assertSurfaceAvailable(desktopSurface, {});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe(
      "DESKTOP_SESSION_REQUIRED"
    );
    expect(() =>
      assertSurfaceAvailable(desktopSurface, { desktopSession: true })
    ).not.toThrow();
  });

  it("executes only the executable prefix and returns partial results before approval", async () => {
    const fixture = createFixture();
    const result = await executeBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "delete" },
        { surface: "items", op: "create", args: { name: "b" } },
      ]),
      depsFor(fixture)
    );
    expect(result.ok).toBe(false);
    expect(result.results).toEqual([{ created: "a" }]);
    expect(result.completed).toBe(1);
    expect(result.partial).toBe(true);
    expect(result.error?.code).toBe("APPROVAL_REQUIRED");
    expect(result.approvalRequired).toMatchObject({
      stepIndex: 1,
      surface: "items",
      op: "delete",
      risk: "guarded",
    });
    expect(fixture.calls).toEqual(["create:a"]);

    const deferred = await executeBatch(
      batchEnvelope([
        { surface: "items", op: "delete" },
        { surface: "items", op: "create", args: { name: "b" } },
      ]),
      depsFor(fixture)
    );
    expect(deferred.ok).toBe(false);
    expect(deferred.results).toEqual([]);
    expect(deferred.completed).toBe(0);
    expect(deferred.partial).toBe(false);
    expect(deferred.error?.code).toBe("APPROVAL_REQUIRED");
    expect(fixture.calls).toEqual(["create:a"]);
  });

  it("executes batches with context and reports runtime errors per stopOnError", async () => {
    const fixture = createFixture();
    const success = await executeBatch(
      batchEnvelope([
        {
          surface: "items",
          op: "create",
          args: { name: "a" },
          target: "t1",
        },
        { surface: "items", query: "list", args: { limit: 2 } },
      ]),
      depsFor(fixture, { channel: "command" })
    );
    expect(success).toMatchObject({
      ok: true,
      results: [{ created: "a" }, { items: [], args: { limit: 2 } }],
      completed: 2,
      partial: false,
    });
    expect(fixture.lastContext).toMatchObject({
      principal: "user-1",
      channel: "command",
      policyRev: "pv_1",
    });

    fixture.calls.length = 0;
    const stopOnError = await executeBatch(
      batchEnvelope([
        { surface: "items", op: "create", args: { name: "a" } },
        { surface: "items", op: "fail" },
        { surface: "items", op: "create", args: { name: "b" } },
      ]),
      depsFor(fixture)
    );
    expect(stopOnError.ok).toBe(false);
    expect(stopOnError.results).toEqual([{ created: "a" }]);
    expect(stopOnError.completed).toBe(1);
    expect(stopOnError.partial).toBe(true);
    expect(stopOnError.error?.code).toBe("INTERNAL");
    expect(stopOnError.runtimeErrors).toHaveLength(1);
    expect(fixture.calls).toEqual(["create:a", "fail"]);

    fixture.calls.length = 0;
    const continueOnError = await executeBatch(
      batchEnvelope(
        [
          { surface: "items", op: "create", args: { name: "a" } },
          { surface: "items", op: "fail" },
          { surface: "items", op: "create", args: { name: "b" } },
        ],
        { stopOnError: false }
      ),
      depsFor(fixture)
    );
    expect(continueOnError.ok).toBe(false);
    expect(continueOnError.results).toEqual([
      { created: "a" },
      { created: "b" },
    ]);
    expect(continueOnError.completed).toBe(2);
    expect(continueOnError.partial).toBe(true);
    expect(continueOnError.error?.code).toBe("INTERNAL");
    expect(continueOnError.runtimeErrors).toHaveLength(1);
    expect(fixture.calls).toEqual(["create:a", "fail", "create:b"]);

    fixture.calls.length = 0;
    const controlFailure = await executeBatch(
      batchEnvelope([{ surface: "items", op: "failControl" }]),
      depsFor(fixture)
    );
    expect(controlFailure.ok).toBe(false);
    expect(controlFailure.results).toEqual([]);
    expect(controlFailure.completed).toBe(0);
    expect(controlFailure.partial).toBe(false);
    expect(controlFailure.error?.code).toBe("NOT_FOUND");
  });

  it("builds deterministic approval bindings", () => {
    const binding = createApprovalBinding({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
      target: "widget-1",
      rev: 3,
      args: { a: 1, b: 2 },
    });
    expect(binding).toMatchObject({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
      target: "widget-1",
      rev: 3,
      singleUse: true,
    });
    expect(binding.argsDigest).toMatch(/^[0-9a-f]{64}$/);
    const reordered = createApprovalBinding({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
      target: "widget-1",
      rev: 3,
      args: { b: 2, a: 1 },
    });
    expect(reordered.argsDigest).toBe(binding.argsDigest);
    const different = createApprovalBinding({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
      args: { a: 2, b: 2 },
    });
    expect(different.argsDigest).not.toBe(binding.argsDigest);

    const minimal = createApprovalBinding({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
    });
    expect(minimal).toEqual({
      policyRev: "pv_1",
      surface: "items",
      op: "delete",
      singleUse: true,
    });
    expect(() =>
      createApprovalBinding(null as unknown as Parameters<typeof createApprovalBinding>[0])
    ).toThrow(ControlError);
    expect(() =>
      createApprovalBinding({ policyRev: "", surface: "items", op: "delete" })
    ).toThrow(ControlError);
    expect(() =>
      createApprovalBinding({ policyRev: "pv_1", surface: " ", op: "delete" })
    ).toThrow(ControlError);
    expect(() =>
      createApprovalBinding({ policyRev: "pv_1", surface: "items", op: "" })
    ).toThrow(ControlError);
    expect(() =>
      createApprovalBinding({
        policyRev: "pv_1",
        surface: "items",
        op: "delete",
        rev: -1,
      })
    ).toThrow(ControlError);
    expect(() =>
      createApprovalBinding({
        policyRev: "pv_1",
        surface: "items",
        op: "delete",
        rev: 1.5,
      })
    ).toThrow(ControlError);
  });
});
