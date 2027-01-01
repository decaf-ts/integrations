import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  DCP_VERSION,
  assertValidEnvelope,
  validateEnvelope,
} from "../../../src/control";

const V = DCP_VERSION;

function expectInvalid(
  envelope: unknown,
  expectedMethod?: Parameters<typeof validateEnvelope>[1],
  limits?: Parameters<typeof validateEnvelope>[2]
) {
  const result = validateEnvelope(envelope, expectedMethod, limits);
  expect(result.valid).toBe(false);
  expect(result.ok).toBe(false);
  expect(result.issues.length).toBeGreaterThan(0);
  return result;
}

describe("control envelope validation", () => {
  it("requires dcp-1 and a determinable method", () => {
    const missing = expectInvalid({ kind: "describe" });
    expect(missing.issues.some((issue) => issue.path === "$.v")).toBe(true);

    const version = expectInvalid({ v: "dcp-2", kind: "describe" });
    expect(version.issues[0]).toMatchObject({
      path: "$.v",
      code: "VERSION_UNSUPPORTED",
    });

    expect(validateEnvelope({ v: V, kind: "describe" })).toMatchObject({
      valid: true,
      ok: true,
      method: "describe",
    });
    expect(expectInvalid(null).issues[0].path).toBe("$");
    expect(expectInvalid([]).issues[0].message).toContain("JSON object");
    const unknown = expectInvalid({ v: V, kind: "bogus" });
    expect(unknown.issues.some((issue) => issue.path === "$.kind")).toBe(true);
    const undetermined = expectInvalid({ v: V });
    expect(undetermined.method).toBeUndefined();
    expect(undetermined.issues[0].message).toContain(
      "cannot determine control operation"
    );
  });

  it("checks expectedMethod against the inferred or explicit kind", () => {
    const mismatch = expectInvalid(
      { v: V, surface: "items", op: "create" },
      "query"
    );
    expect(mismatch.method).toBe("execute");
    expect(mismatch.issues[0].path).toBe("$.kind");
    expect(
      validateEnvelope({ v: V, surface: "items", op: "create" }, "execute").valid
    ).toBe(true);
  });

  it("validates shared envelope fields: id, session, idem, expect, return", () => {
    const valid = {
      v: V,
      kind: "execute",
      surface: "items",
      op: "create",
      id: "req-1",
      session: "sess-1",
      idem: "idem-key",
      expect: { rev: 0 },
      return: { view: "full", fields: ["id", "profile.email"] },
    };
    expect(validateEnvelope(valid).valid).toBe(true);

    expectInvalid({ ...valid, id: "" });
    expectInvalid({ ...valid, session: "   " });
    expectInvalid({ ...valid, idem: "has space" });
    expectInvalid({ ...valid, idem: "" });
    expectInvalid({ ...valid, expect: "rev" });
    expectInvalid({ ...valid, expect: { rev: -1 } });
    expectInvalid({ ...valid, expect: {} });
    expectInvalid({ ...valid, expect: { rev: 1.5 } });
    expectInvalid({ ...valid, return: true });
    expectInvalid({ ...valid, return: { view: "wat" } });
    expectInvalid({ ...valid, return: { fields: "id" } });
    expectInvalid({ ...valid, return: { fields: ["id", ""] } });
    expectInvalid({ ...valid, timeoutMs: 0 });

    const assertions = validateEnvelope({ ...valid, timeoutMs: 50 });
    expect(assertions.valid).toBe(true);
  });

  it("validates describe envelopes and selectors", () => {
    expect(
      validateEnvelope({
        v: V,
        kind: "describe",
        surface: "usage",
        prefix: "usage.",
        tags: ["billing"],
        detail: "schema",
        cursor: "c:page:MQ",
        limit: 10,
      })
    ).toMatchObject({ valid: true, method: "describe" });

    expect(
      validateEnvelope({
        v: V,
        kind: "describe",
        describe: { surface: "usage", detail: "full", limit: 5, cursor: "e_1" },
      }).valid
    ).toBe(true);
    expect(validateEnvelope({ v: V, detail: "compact" }).method).toBe("describe");
    expect(validateEnvelope({ v: V, surface: "usage" }).method).toBe("describe");

    expectInvalid({ v: V, kind: "describe", detail: "verbose" });
    expectInvalid({ v: V, kind: "describe", limit: 0 });
    expectInvalid({ v: V, kind: "describe", limit: 1.5 });
    expectInvalid({ v: V, kind: "describe", cursor: "bad" });
    expectInvalid({ v: V, kind: "describe", tags: [""] });
    expectInvalid({ v: V, kind: "describe", tags: [1] });
    expectInvalid({ v: V, kind: "describe", surface: "" });
    expectInvalid({ v: V, kind: "describe", describe: "yes" });
    expectInvalid({ v: V, kind: "describe", describe: { detail: "bad" } });
  });

  it("validates query envelopes", () => {
    expect(
      validateEnvelope({
        v: V,
        kind: "query",
        surface: "usage",
        query: "summary",
        target: "widget-1",
        args: { limit: 5 },
        cursor: "c:query:MQ",
        limit: 25,
      })
    ).toMatchObject({ valid: true, method: "query" });
    expect(
      validateEnvelope({ v: V, surface: "usage", query: "summary" })
    ).toMatchObject({ valid: true, method: "query" });

    const missingSurface = expectInvalid({ v: V, kind: "query", query: "summary" });
    expect(missingSurface.issues.some((issue) => issue.path === "$.surface")).toBe(
      true
    );
    const missingQuery = expectInvalid({ v: V, kind: "query", surface: "usage" });
    expect(missingQuery.issues.some((issue) => issue.path === "$.query")).toBe(
      true
    );
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "" });
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "q", args: [] });
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "q", args: null });
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "q", target: "" });
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "q", cursor: "nope" });
    expectInvalid({ v: V, kind: "query", surface: "usage", query: "q", limit: 0 });
  });

  it("validates execute envelopes", () => {
    expect(
      validateEnvelope({
        v: V,
        kind: "execute",
        surface: "items",
        op: "create",
        target: "widget-1",
        args: { name: "a" },
        approvalId: "apr_1",
        expect: { rev: 2 },
      })
    ).toMatchObject({ valid: true, method: "execute" });
    expect(
      validateEnvelope({ v: V, surface: "items", op: "create" }).method
    ).toBe("execute");

    const missingSurface = expectInvalid({ v: V, kind: "execute", op: "create" });
    expect(missingSurface.issues.some((issue) => issue.path === "$.surface")).toBe(
      true
    );
    const missingOp = expectInvalid({ v: V, kind: "execute", surface: "items" });
    expect(missingOp.issues.some((issue) => issue.path === "$.op")).toBe(true);
    expectInvalid({ v: V, kind: "execute", surface: "items", op: "" });
    expectInvalid({
      v: V,
      kind: "execute",
      surface: "items",
      op: "create",
      target: "",
    });
    expectInvalid({
      v: V,
      kind: "execute",
      surface: "items",
      op: "create",
      approvalId: "",
    });
    expectInvalid({
      v: V,
      kind: "execute",
      surface: "items",
      op: "create",
      args: "no",
    });
    expectInvalid({
      v: V,
      kind: "execute",
      surface: "items",
      op: "create",
      timeoutMs: -1,
    });
  });

  it("validates batch envelopes and steps against protocol limits", () => {
    expect(
      validateEnvelope({
        v: V,
        kind: "batch",
        stopOnError: false,
        atomic: false,
        steps: [
          { surface: "items", op: "create", args: { name: "a" } },
          {
            surface: "items",
            query: "list",
            cursor: "c:query:MQ",
            limit: 5,
            return: { view: "summary" },
            idem: "step-key",
            expect: { rev: 1 },
            timeoutMs: 500,
          },
        ],
      })
    ).toMatchObject({ valid: true, method: "batch" });
    expect(
      validateEnvelope({
        v: V,
        steps: [{ surface: "items", op: "create" }],
      }).method
    ).toBe("batch");

    expectInvalid({ v: V, kind: "batch", steps: [] });
    expectInvalid({ v: V, kind: "batch", steps: "nope" });
    expectInvalid({ v: V, kind: "batch", steps: [], stopOnError: "yes" });
    expectInvalid({ v: V, kind: "batch", steps: [], atomic: "yes" });

    const thirtyTwo = Array.from({ length: 32 }, (_, index) => ({
      surface: "items",
      op: `op${index}`,
    }));
    expect(
      validateEnvelope({ v: V, kind: "batch", steps: thirtyTwo }).valid
    ).toBe(true);
    const tooMany = expectInvalid({
      v: V,
      kind: "batch",
      steps: [...thirtyTwo, { surface: "items", op: "extra" }],
    });
    expect(
      tooMany.issues.some((issue) => issue.message.includes("maxBatchSteps"))
    ).toBe(true);

    const stepErrorCases: Array<Record<string, unknown>> = [
      { surface: "items" },
      { surface: "items", op: "create", query: "list" },
      {},
      "not-an-object",
      { op: "create" },
      { surface: "", op: "create" },
      { surface: "items", op: "" },
      { surface: "items", query: "" },
      { surface: "items", op: "create", target: "" },
      { surface: "items", op: "create", args: [] },
      { surface: "items", op: "create", idem: "" },
      { surface: "items", op: "create", expect: { rev: -1 } },
      { surface: "items", op: "create", return: { view: "bad" } },
      { surface: "items", op: "create", timeoutMs: 0 },
      { surface: "items", op: "create", timeoutMs: 120001 },
    ];
    for (const step of stepErrorCases) {
      expectInvalid({ v: V, kind: "batch", steps: [step] });
    }
    expect(
      validateEnvelope(
        {
          v: V,
          kind: "batch",
          steps: [{ surface: "items", op: "create", timeoutMs: 500 }],
        },
        undefined,
        { maxWaitMs: 1000 }
      ).valid
    ).toBe(true);
    expectInvalid(
      {
        v: V,
        kind: "batch",
        steps: [{ surface: "items", op: "create", timeoutMs: 1001 }],
      },
      undefined,
      { maxWaitMs: 1000 }
    );
    expect(
      validateEnvelope({
        v: V,
        kind: "batch",
        steps: [{ surface: "items", op: "create", timeoutMs: 120000 }],
      }).valid
    ).toBe(true);
  });

  it("validates subscribe envelopes", () => {
    expect(
      validateEnvelope({
        v: V,
        kind: "subscribe",
        subscribe: true,
      })
    ).toMatchObject({ valid: true, method: "subscribe" });
    expect(
      validateEnvelope({
        v: V,
        kind: "subscribe",
        surface: "items",
        event: "changed",
        events: ["created", "updated"],
        target: "widget-1",
        after: "e_1",
        cursor: "c:sub:MQ",
        limit: 5,
        ttlMs: 1000,
        bufferSize: 10,
        filter: { name: "a" },
      }).valid
    ).toBe(true);
    expect(
      validateEnvelope({ v: V, kind: "subscribe", events: ["created"] }).valid
    ).toBe(true);
    expect(
      validateEnvelope({ v: V, surface: "items", event: "changed" }).method
    ).toBe("subscribe");

    const empty = expectInvalid({ v: V, kind: "subscribe" });
    expect(
      empty.issues.some((issue) => issue.message.includes("requires subscribe"))
    ).toBe(true);
    expectInvalid({ v: V, kind: "subscribe", surface: "" });
    expectInvalid({ v: V, kind: "subscribe", event: "" });
    expectInvalid({ v: V, kind: "subscribe", events: [] });
    expectInvalid({ v: V, kind: "subscribe", events: [""] });
    expectInvalid({ v: V, kind: "subscribe", events: "created" });
    expectInvalid({ v: V, kind: "subscribe", after: "bad" });
    expectInvalid({ v: V, kind: "subscribe", limit: 0 });
    expectInvalid({ v: V, kind: "subscribe", ttlMs: 0 });
    expectInvalid({ v: V, kind: "subscribe", ttlMs: -1 });
    expectInvalid({ v: V, kind: "subscribe", bufferSize: 0 });
    expectInvalid({ v: V, kind: "subscribe", filter: [] });
  });

  it("validates wait envelopes and enforces maxWaitMs", () => {
    expect(
      validateEnvelope({ v: V, kind: "wait", wait: true })
    ).toMatchObject({ valid: true, method: "wait" });
    expect(
      validateEnvelope({
        v: V,
        kind: "wait",
        until: "items.created",
        surface: "items",
        event: "changed",
        events: ["a", "b"],
        target: "widget-1",
        after: "e_1",
        cursor: "c:wait:MQ",
        limit: 5,
        timeoutMs: 120000,
      }).valid
    ).toBe(true);
    expect(
      validateEnvelope({
        v: V,
        kind: "wait",
        wait: { surface: "items", event: "changed", timeoutMs: 500 },
      }).valid
    ).toBe(true);
    expect(validateEnvelope({ v: V, until: "items.created" }).method).toBe("wait");

    const empty = expectInvalid({ v: V, kind: "wait" });
    expect(
      empty.issues.some((issue) => issue.message.includes("requires wait"))
    ).toBe(true);
    expectInvalid({ v: V, kind: "wait", wait: "yes" });
    expectInvalid({ v: V, kind: "wait", wait: [] });
    expectInvalid({ v: V, kind: "wait", wait: true, timeoutMs: 0 });
    expectInvalid({ v: V, kind: "wait", wait: true, timeoutMs: -1 });
    expectInvalid({ v: V, kind: "wait", wait: true, timeoutMs: 1.5 });
    expectInvalid({ v: V, kind: "wait", wait: true, timeoutMs: 120001 });
    expectInvalid({
      v: V,
      kind: "wait",
      wait: { surface: "items", timeoutMs: 120001 },
    });
    expectInvalid(
      { v: V, kind: "wait", wait: true, timeoutMs: 501 },
      undefined,
      { maxWaitMs: 500 }
    );
    expect(
      validateEnvelope(
        { v: V, kind: "wait", wait: true, timeoutMs: 500 },
        undefined,
        { maxWaitMs: 500 }
      ).valid
    ).toBe(true);
    expectInvalid({ v: V, kind: "wait", wait: true, event: "" });
    expectInvalid({ v: V, kind: "wait", wait: true, events: [] });
    expectInvalid({ v: V, kind: "wait", wait: true, after: "bad" });
    expectInvalid({ v: V, kind: "wait", wait: true, limit: 0 });
    expectInvalid({ v: V, kind: "wait", wait: true, target: "" });
  });

  it("validates jobs envelopes", () => {
    expect(validateEnvelope({ v: V, kind: "jobs" }).valid).toBe(true);
    expect(
      validateEnvelope({
        v: V,
        kind: "jobs",
        action: "cancel",
        job: "job-1",
        jobId: "job-2",
        jobs: ["job-1", "job-2"],
        status: "running",
        cursor: "c:jobs:MQ",
        limit: 10,
      })
    ).toMatchObject({ valid: true, method: "jobs" });
    expect(validateEnvelope({ v: V, job: "job-1" }).method).toBe("jobs");
    expect(validateEnvelope({ v: V, jobs: ["job-1"] }).method).toBe("jobs");

    expectInvalid({ v: V, kind: "jobs", action: "" });
    expectInvalid({ v: V, kind: "jobs", job: "" });
    expectInvalid({ v: V, kind: "jobs", jobId: "" });
    expectInvalid({ v: V, kind: "jobs", jobs: [""] });
    expectInvalid({ v: V, kind: "jobs", jobs: "job-1" });
    expectInvalid({ v: V, kind: "jobs", status: "" });
    expectInvalid({ v: V, kind: "jobs", cursor: "bad" });
    expectInvalid({ v: V, kind: "jobs", limit: 0 });
  });

  it("assertValidEnvelope throws ControlError with issue details", () => {
    expect(() => assertValidEnvelope({ v: V, kind: "describe" })).not.toThrow();

    let versionError: unknown;
    try {
      assertValidEnvelope({ v: "dcp-2", kind: "describe" });
    } catch (error) {
      versionError = error;
    }
    expect(versionError).toBeInstanceOf(ControlError);
    expect((versionError as ControlError).controlCode).toBe(
      "VERSION_UNSUPPORTED"
    );
    expect(
      Array.isArray((versionError as ControlError).details?.issues)
    ).toBe(true);

    let validationError: unknown;
    try {
      assertValidEnvelope({ v: V, kind: "query", cube: true });
    } catch (error) {
      validationError = error;
    }
    expect(validationError).toBeInstanceOf(ControlError);
    expect((validationError as ControlError).controlCode).toBe("VALIDATION");
  });
});
