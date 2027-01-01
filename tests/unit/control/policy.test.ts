import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  ControlPolicyEvaluator,
  DEFAULT_POLICY_ALLOW,
  DEFAULT_POLICY_DENY,
  DEFAULT_VOICE_ALLOW,
  DEFAULT_VOICE_DENY,
  PolicyVersionTracker,
  PROTECTED_SETTING_PREFIXES,
  assertValidPolicy,
  createDefaultPolicy,
  createPolicyAuditRecord,
  createPolicyEvaluator,
  createSettingDescriptor,
  evaluatePolicy,
  filterControlWritableSettings,
  isControlWritableSetting,
  isManifestCacheValid,
  isPolicyEvaluator,
  isProtectedSettingKey,
  isProtectedSettingOp,
  matchPolicyGlob,
  policyCacheKey,
  policyChanged,
  validatePolicy,
} from "../../../src/control";
import type {
  ControlPolicy,
  ControlPolicyOpTarget,
  ControlPolicyRequest,
} from "../../../src/control";

function target(
  surface: string,
  name: string,
  overrides: Partial<ControlPolicyOpTarget> = {}
): ControlPolicyOpTarget {
  return {
    surface,
    name,
    risk: "read",
    tier: "read",
    ...overrides,
  };
}

function request(
  overrides: Partial<ControlPolicyRequest> = {}
): ControlPolicyRequest {
  return {
    principal: "user-1",
    channel: "tool",
    op: target("usage", "summary"),
    ...overrides,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("control policy truth table", () => {
  it("builds the default local-user profile", () => {
    const policy = createDefaultPolicy();
    expect(policy.policyRev).toBe("pv_1");
    expect(policy.defaultProfile).toBe("local-user");
    expect(policy.profiles).toHaveLength(1);
    const profile = policy.profiles[0];
    expect(profile.id).toBe("local-user");
    expect(profile.allow).toEqual([...DEFAULT_POLICY_ALLOW]);
    expect(profile.deny).toEqual([...DEFAULT_POLICY_DENY]);
    expect(profile.channels?.voice).toEqual({
      allow: [...DEFAULT_VOICE_ALLOW],
      deny: [...DEFAULT_VOICE_DENY],
    });
    expect(profile.channels?.command).toEqual({
      allow: [...DEFAULT_POLICY_ALLOW],
    });
    expect(validatePolicy(policy).valid).toBe(true);
  });

  it("honors createDefaultPolicy overrides", () => {
    const policy = createDefaultPolicy({
      policyRev: "pv_custom",
      defaultProfile: "custom",
      allow: ["tier:read"],
      deny: ["risk:admin"],
      voiceAllow: ["usage.cost.summary"],
      voiceDeny: ["desktop.*"],
      commandAllow: [],
      commandDeny: ["items.delete"],
      extraProfiles: [
        { id: "extra", allow: ["tier:read"], deny: [] },
      ],
    });
    expect(policy.policyRev).toBe("pv_custom");
    expect(policy.defaultProfile).toBe("custom");
    expect(policy.profiles.map((profile) => profile.id)).toEqual([
      "local-user",
      "extra",
    ]);
    expect(policy.profiles[0].allow).toEqual(["tier:read"]);
    expect(policy.profiles[0].deny).toEqual(["risk:admin"]);
    expect(policy.profiles[0].channels?.voice).toEqual({
      allow: ["usage.cost.summary"],
      deny: ["desktop.*"],
    });
    expect(policy.profiles[0].channels?.command).toEqual({
      allow: [],
      deny: ["items.delete"],
    });
  });

  it("allows tier:read and safe tier:app operations by default", () => {
    const policy = createDefaultPolicy();
    const read = evaluatePolicy(policy, request());
    expect(read).toMatchObject({
      allow: true,
      decision: "allow",
      reasonCode: "ALLOWED",
      policyRev: "pv_1",
      channel: "tool",
      op: "usage.summary",
      surface: "usage",
      matchedProfiles: ["local-user"],
    });

    const app = evaluatePolicy(
      policy,
      request({
        op: target("items", "create", { risk: "write", tier: "app" }),
      })
    );
    expect(app.allow).toBe(true);
    expect(app.reasonCode).toBe("ALLOWED");
  });

  it("denies admin, creator, workflow.publish, os and desktop.input operations", () => {
    const policy = createDefaultPolicy();
    const cases: Array<{
      op: ControlPolicyOpTarget;
      entry: string;
    }> = [
      {
        op: target("admin", "reset", { risk: "admin", tier: "admin" }),
        entry: "risk:admin",
      },
      {
        op: target("admin", "reset", { risk: "admin", tier: "read" }),
        entry: "risk:admin",
      },
      {
        op: target("creator", "approve", { risk: "write", tier: "creator" }),
        entry: "creator.approve",
      },
      {
        op: target("creator", "apply", { risk: "write", tier: "creator" }),
        entry: "creator.apply",
      },
      {
        op: target("creator", "rollback", { risk: "write", tier: "creator" }),
        entry: "creator.rollback",
      },
      {
        op: target("workflow", "publish", { risk: "write", tier: "workflow" }),
        entry: "workflow.publish",
      },
      {
        op: target("os", "exec", { risk: "os", tier: "os" }),
        entry: "os.*",
      },
      {
        op: target("desktop", "desktop.input.type", { risk: "ui", tier: "read" }),
        entry: "desktop.input.*",
      },
    ];

    for (const testCase of cases) {
      const decision = evaluatePolicy(policy, request({ op: testCase.op }));
      expect(decision.allow).toBe(false);
      expect(decision.decision).toBe("deny");
      expect(decision.reasonCode).toBe("EXPLICIT_DENY");
      expect(decision.entry).toBe(testCase.entry);
    }
  });

  it("denies protected security and approval settings even when allowed", () => {
    const policy = createDefaultPolicy();
    const securityKey = evaluatePolicy(
      policy,
      request({
        op: target("settings", "set", { risk: "write", tier: "app" }),
        settingKey: "settings.security.token",
      })
    );
    expect(securityKey).toMatchObject({
      allow: false,
      reasonCode: "PROTECTED_SETTING",
      matchedProfiles: [],
    });

    const approvalKey = evaluatePolicy(
      policy,
      request({
        op: target("settings", "set", { risk: "write", tier: "app" }),
        settingKey: "settings.approval.mode",
      })
    );
    expect(approvalKey.allow).toBe(false);
    expect(approvalKey.reasonCode).toBe("PROTECTED_SETTING");

    const securityOp = evaluatePolicy(
      policy,
      request({
        op: target("security", "scan", { risk: "admin", tier: "admin" }),
      })
    );
    expect(securityOp.allow).toBe(false);
    expect(securityOp.reasonCode).toBe("PROTECTED_SETTING");
  });

  it("narrows the voice channel to the safe allowlist and denies desktop", () => {
    const policy = createDefaultPolicy();
    const safeOps = [
      "usage.cost.summary",
      "inbox.list",
      "session.create",
      "session.focus",
      "settings.set",
      "workspace.list",
    ];
    for (const fullName of safeOps) {
      const decision = evaluatePolicy(
        policy,
        request({
          channel: "voice",
          op: target(fullName.split(".")[0], fullName, {
            risk: "write",
            tier: "read",
          }),
        })
      );
      expect(decision.allow).toBe(true);
      expect(decision.channel).toBe("voice");
      expect(decision.reasonCode).toBe("ALLOWED");
    }

    const notVoiceSafe = evaluatePolicy(
      policy,
      request({
        channel: "voice",
        op: target("docs", "list"),
      })
    );
    expect(notVoiceSafe.allow).toBe(false);
    expect(notVoiceSafe.reasonCode).toBe("CHANNEL_NOT_ALLOWED");

    const desktop = evaluatePolicy(
      policy,
      request({
        channel: "voice",
        op: target("desktop", "list", { risk: "ui", tier: "read" }),
      })
    );
    expect(desktop.allow).toBe(false);
    expect(desktop.reasonCode).toBe("CHANNEL_DENY");
    expect(desktop.entry).toBe("desktop.*");

    const protectedVoice = evaluatePolicy(
      policy,
      request({
        channel: "voice",
        op: target("settings", "set", { risk: "write", tier: "read" }),
        args: { key: "security.mode", value: true },
      })
    );
    expect(protectedVoice.allow).toBe(false);
    expect(protectedVoice.reasonCode).toBe("PROTECTED_SETTING");
  });

  it("requires every applicable profile to allow (intersection)", () => {
    const policy: ControlPolicy = {
      policyRev: "pv_intersection",
      profiles: [
        { id: "p1", allow: ["tier:read"], deny: [] },
        { id: "p2", allow: ["tier:read"], deny: [] },
      ],
    };
    const allowed = evaluatePolicy(policy, request());
    expect(allowed.allow).toBe(true);
    expect(allowed.matchedProfiles).toEqual(["p1", "p2"]);

    const missingAllow: ControlPolicy = {
      policyRev: "pv_intersection",
      profiles: [
        { id: "p1", allow: ["tier:read"], deny: [] },
        { id: "p2", allow: [], deny: [] },
      ],
    };
    const denied = evaluatePolicy(missingAllow, request());
    expect(denied.allow).toBe(false);
    expect(denied.reasonCode).toBe("NOT_ALLOWED");
    expect(denied.profileId).toBe("p2");
    expect(denied.matchedProfiles).toEqual(["p1", "p2"]);
  });

  it("applies deny-wins across applicable profiles", () => {
    const policy: ControlPolicy = {
      policyRev: "pv_deny_wins",
      profiles: [
        { id: "p1", allow: ["tier:read"], deny: [] },
        {
          id: "p2",
          allow: ["tier:read"],
          deny: ["usage.summary"],
        },
      ],
    };
    const decision = evaluatePolicy(policy, request());
    expect(decision.allow).toBe(false);
    expect(decision.reasonCode).toBe("EXPLICIT_DENY");
    expect(decision.profileId).toBe("p2");
    expect(decision.entry).toBe("usage.summary");
    expect(decision.matchedProfiles).toEqual(["p1", "p2"]);
  });

  it("default-denies when no profile applies or no explicit allow matches", () => {
    const noApplicable: ControlPolicy = {
      policyRev: "pv_scoped",
      profiles: [
        {
          id: "other",
          allow: ["tier:read"],
          deny: [],
          scopes: { user: "someone-else" },
        },
      ],
    };
    const missing = evaluatePolicy(noApplicable, request());
    expect(missing.allow).toBe(false);
    expect(missing.reasonCode).toBe("NO_APPLICABLE_PROFILE");
    expect(missing.matchedProfiles).toEqual([]);

    const emptyAllow: ControlPolicy = {
      policyRev: "pv_empty",
      profiles: [{ id: "p1", allow: [], deny: [] }],
    };
    const notAllowed = evaluatePolicy(emptyAllow, request());
    expect(notAllowed.allow).toBe(false);
    expect(notAllowed.reasonCode).toBe("NOT_ALLOWED");
    expect(notAllowed.profileId).toBe("p1");

    const emptyProfiles: ControlPolicy = { policyRev: "pv_none", profiles: [] };
    expect(evaluatePolicy(emptyProfiles, request()).reasonCode).toBe(
      "NO_APPLICABLE_PROFILE"
    );

    const wildcard: ControlPolicy = {
      policyRev: "pv_all",
      profiles: [{ id: "all", allow: ["*"], deny: [] }],
    };
    expect(evaluatePolicy(wildcard, request()).allow).toBe(true);
  });

  it("channel overrides can only narrow, never widen", () => {
    const widenAttempt: ControlPolicy = {
      policyRev: "pv_narrow",
      profiles: [
        {
          id: "p1",
          allow: ["tier:read"],
          deny: [],
          channels: { tool: { allow: ["tier:app"] } },
        },
      ],
    };
    const widened = evaluatePolicy(
      widenAttempt,
      request({
        op: target("items", "create", { risk: "write", tier: "app" }),
      })
    );
    expect(widened.allow).toBe(false);
    expect(widened.reasonCode).toBe("NOT_ALLOWED");

    const narrowedAllowed = evaluatePolicy(widenAttempt, request());
    expect(narrowedAllowed.allow).toBe(false);
    expect(narrowedAllowed.reasonCode).toBe("CHANNEL_NOT_ALLOWED");

    const channelDeny: ControlPolicy = {
      policyRev: "pv_narrow",
      profiles: [
        {
          id: "p1",
          allow: ["tier:read"],
          deny: [],
          channels: { tool: { deny: ["usage.*"] } },
        },
      ],
    };
    const denied = evaluatePolicy(channelDeny, request());
    expect(denied.allow).toBe(false);
    expect(denied.reasonCode).toBe("CHANNEL_DENY");
    expect(denied.entry).toBe("usage.*");
  });

  it("scopes profiles by user, tenant, workspace and session", () => {
    const policy: ControlPolicy = {
      policyRev: "pv_scoped",
      profiles: [
        {
          id: "scoped",
          allow: ["tier:read"],
          deny: [],
          scopes: {
            user: ["alice", "bob"],
            tenant: "t1",
            workspace: "w1",
            session: ["s1", "s2"],
          },
        },
      ],
    };
    const matching = evaluatePolicy(
      policy,
      request({
        principal: "alice",
        tenant: "t1",
        workspace: "w1",
        session: "s2",
      })
    );
    expect(matching.allow).toBe(true);
    expect(matching.matchedProfiles).toEqual(["scoped"]);

    const mismatches: Array<Partial<ControlPolicyRequest>> = [
      { principal: "carol", tenant: "t1", workspace: "w1", session: "s1" },
      { principal: "alice", tenant: "t2", workspace: "w1", session: "s1" },
      { principal: "alice", tenant: "t1", workspace: "w2", session: "s1" },
      { principal: "alice", tenant: "t1", workspace: "w1", session: "s3" },
      { principal: "alice", tenant: "t1", workspace: "w1" },
    ];
    for (const overrides of mismatches) {
      const decision = evaluatePolicy(policy, request(overrides));
      expect(decision.allow).toBe(false);
      expect(decision.reasonCode).toBe("NO_APPLICABLE_PROFILE");
    }

    const multi: ControlPolicy = {
      policyRev: "pv_multi",
      profiles: [
        {
          id: "p-alice",
          allow: ["tier:read"],
          deny: [],
          scopes: { user: "alice" },
        },
        {
          id: "p-bob",
          allow: ["tier:app"],
          deny: [],
          scopes: { user: "bob" },
        },
      ],
    };
    const bobAllowed = evaluatePolicy(
      multi,
      request({
        principal: "bob",
        op: target("items", "create", { risk: "write", tier: "app" }),
      })
    );
    expect(bobAllowed.allow).toBe(true);
    expect(bobAllowed.matchedProfiles).toEqual(["p-bob"]);

    const bobRead = evaluatePolicy(multi, request({ principal: "bob" }));
    expect(bobRead.allow).toBe(false);
    expect(bobRead.reasonCode).toBe("NOT_ALLOWED");
    expect(bobRead.matchedProfiles).toEqual(["p-bob"]);
  });

  it("validates policy documents and throws ControlError", () => {
    expect(validatePolicy(null as unknown as ControlPolicy).valid).toBe(false);
    expect(
      validatePolicy({ policyRev: "", profiles: "nope" } as unknown as ControlPolicy)
        .valid
    ).toBe(false);
    const invalid = validatePolicy({
      policyRev: "pv",
      defaultProfile: 1,
      profiles: [
        { id: "dup", allow: ["tier:read"], deny: [] },
        { id: "dup", allow: "tier:read", scopes: { user: [] } },
        {
          id: "p3",
          channels: { bogus: { allow: ["x"] }, tool: { allow: [""] } },
        },
      ],
    } as unknown as ControlPolicy);
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.defaultProfile",
        "$.profiles[1].id",
        "$.profiles[1].allow",
        "$.profiles[1].scopes.user",
        "$.profiles[2].channels.bogus",
        "$.profiles[2].channels.tool.allow[0]",
      ])
    );

    expect(() => assertValidPolicy({ policyRev: "pv", profiles: [] })).not.toThrow();
    let thrown: unknown;
    try {
      assertValidPolicy({ policyRev: "", profiles: [] });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");
    expect(() =>
      evaluatePolicy({ policyRev: "", profiles: [] }, request())
    ).toThrow(ControlError);
  });
});

describe("protected settings", () => {
  it("detects protected setting keys across all reserved segments", () => {
    const protectedKeys = [
      "approval.required",
      "approvals.queue",
      "security.level",
      "auth.mode",
      "credentials.aws",
      "policy.rev",
      "tenant.id",
      "RLS.policy",
      "plugin-trust.mode",
      "plugin_trust.mode",
      "seams.list",
      "settings.security.token",
      "settings.approval.mode",
      "settings.auth.mode",
      "settings.credentials.aws",
      "settings.policy.rev",
      "settings.tenant.id",
      "settings.rls.policy",
      "settings.plugin-trust.level",
      "settings.approvals.queue",
      "settings.seams.list",
    ];
    for (const key of protectedKeys) {
      expect(isProtectedSettingKey(key)).toBe(true);
    }
    for (const key of [
      "theme",
      "workspace.name",
      "settings.theme",
      "notifications.email",
      "",
    ]) {
      expect(isProtectedSettingKey(key)).toBe(false);
    }
    expect(isProtectedSettingKey(123 as unknown as string)).toBe(false);
    expect(PROTECTED_SETTING_PREFIXES).toEqual(
      expect.arrayContaining([
        "approval",
        "security",
        "auth",
        "credentials",
        "policy",
        "tenant",
        "rls",
        "plugin-trust",
        "seams",
      ])
    );
  });

  it("detects protected setting operations", () => {
    for (const op of [
      "settings.security.set",
      "security.update",
      "approval.grant",
      "approvals.list",
      "auth.login",
      "credentials.set",
      "policy.update",
      "tenant.set",
      "rls.apply",
      "plugin-trust.set",
      "seams.set",
    ]) {
      expect(isProtectedSettingOp(op)).toBe(true);
    }
    for (const op of [
      "settings.set",
      "settings.theme",
      "usage.cost.summary",
      "items.create",
      "",
    ]) {
      expect(isProtectedSettingOp(op)).toBe(false);
    }
    expect(isProtectedSettingOp(null as unknown as string)).toBe(false);
  });

  it("denies protected settings even when a wildcard allow matches", () => {
    const allowAll: ControlPolicy = {
      policyRev: "pv_all",
      profiles: [{ id: "all", allow: ["*"], deny: [] }],
    };
    const protectedByKey = evaluatePolicy(
      allowAll,
      request({
        op: target("settings", "security.set", { risk: "write", tier: "app" }),
        settingKey: "security.foo",
      })
    );
    expect(protectedByKey.allow).toBe(false);
    expect(protectedByKey.reasonCode).toBe("PROTECTED_SETTING");
    expect(protectedByKey.entry).toBe("security.foo");

    const protectedByArgs = evaluatePolicy(
      allowAll,
      request({
        op: target("settings", "settings.security.set", {
          risk: "write",
          tier: "app",
        }),
        args: { key: "settings.security.foo", value: 1 },
      })
    );
    expect(protectedByArgs.allow).toBe(false);
    expect(protectedByArgs.reasonCode).toBe("PROTECTED_SETTING");
    expect(protectedByArgs.entry).toBe("settings.security.foo");

    const protectedByOp = evaluatePolicy(
      allowAll,
      request({
        op: target("tenant", "update", { risk: "write", tier: "app" }),
      })
    );
    expect(protectedByOp.allow).toBe(false);
    expect(protectedByOp.reasonCode).toBe("PROTECTED_SETTING");
  });

  it("marks protected setting descriptors non-writable", () => {
    const protectedDescriptor = createSettingDescriptor({
      key: "settings.security.mode",
      title: "Security",
      controlWritable: true,
    });
    expect(protectedDescriptor).toMatchObject({
      key: "settings.security.mode",
      protected: true,
      controlWritable: false,
      reason: "protected setting is never control-writable",
    });

    const explicitlyProtected = createSettingDescriptor({
      key: "theme",
      protected: true,
      controlWritable: true,
      reason: "custom",
    });
    expect(explicitlyProtected).toMatchObject({
      protected: true,
      controlWritable: false,
      reason: "custom",
    });

    const writable = createSettingDescriptor({
      key: "theme",
      controlWritable: true,
    });
    expect(writable).toMatchObject({
      protected: false,
      controlWritable: true,
    });
    expect(writable).not.toHaveProperty("reason");

    const readOnly = createSettingDescriptor({ key: "workspace.name" });
    expect(readOnly).toMatchObject({
      protected: false,
      controlWritable: false,
    });

    expect(() =>
      createSettingDescriptor({ key: "" })
    ).toThrow(ControlError);
    expect(() =>
      createSettingDescriptor(null as unknown as { key: string })
    ).toThrow(ControlError);

    expect(isControlWritableSetting("theme")).toBe(true);
    expect(isControlWritableSetting("security.mode")).toBe(false);
    expect(isControlWritableSetting("")).toBe(false);
    expect(isControlWritableSetting(writable)).toBe(true);
    expect(isControlWritableSetting(readOnly)).toBe(false);
    expect(isControlWritableSetting(protectedDescriptor)).toBe(false);
    expect(isControlWritableSetting({ key: "theme", protected: true, controlWritable: true })).toBe(
      false
    );

    expect(
      filterControlWritableSettings([
        { key: "theme", controlWritable: true },
        { key: "security.mode", controlWritable: true },
        { key: "workspace.name" },
      ])
    ).toEqual([
      {
        key: "theme",
        protected: false,
        controlWritable: true,
      },
    ]);
  });
});

describe("policy audit, evaluator and version helpers", () => {
  it("emits audit records without secrets, tokens or request arguments", () => {
    const policy = createDefaultPolicy({ policyRev: "pv_audit" });
    const req = request({
      principal: "alice",
      tenant: "t1",
      workspace: "w1",
      session: "s1",
      target: "widget-1",
      args: { token: "supersecret-token", password: "hunter2" },
    });
    const decision = evaluatePolicy(policy, req);
    expect(decision.allow).toBe(true);
    const record = createPolicyAuditRecord(
      req,
      decision,
      new Date("2024-01-02T03:04:05.000Z")
    );
    expect(record).toEqual({
      timestamp: "2024-01-02T03:04:05.000Z",
      principal: "alice",
      tenant: "t1",
      workspace: "w1",
      session: "s1",
      channel: "tool",
      policyRev: "pv_audit",
      op: "usage.summary",
      surface: "usage",
      target: "widget-1",
      decision: "allow",
      reasonCode: "ALLOWED",
      reason: "allowed by 1 applicable profile(s)",
    });
    expect(Object.keys(record)).not.toEqual(
      expect.arrayContaining(["args", "token", "idem"])
    );
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("supersecret-token");
    expect(serialized).not.toContain("hunter2");
    expect(createPolicyAuditRecord(req, decision, 0).timestamp).toBe(
      "1970-01-01T00:00:00.000Z"
    );

    const protectedReq = request({
      op: target("settings", "set", { risk: "write", tier: "app" }),
      settingKey: "security.mode",
      args: { value: "top-secret" },
    });
    const protectedDecision = evaluatePolicy(policy, protectedReq);
    const protectedRecord = createPolicyAuditRecord(
      protectedReq,
      protectedDecision,
      1000
    );
    expect(protectedRecord.reasonCode).toBe("PROTECTED_SETTING");
    expect(JSON.stringify(protectedRecord)).not.toContain("top-secret");
    expect(JSON.stringify(protectedRecord)).not.toContain("security.mode");
  });

  it("wraps policy evaluation in an immutable evaluator", () => {
    const policy = createDefaultPolicy();
    const evaluator = createPolicyEvaluator(policy);
    expect(evaluator).toBeInstanceOf(ControlPolicyEvaluator);
    expect(isPolicyEvaluator(evaluator)).toBe(true);
    expect(isPolicyEvaluator({})).toBe(false);
    expect(evaluator.policyRev).toBe("pv_1");
    expect(evaluator.allows(request())).toBe(true);
    expect(evaluator.decide(request()).reasonCode).toBe("ALLOWED");
    expect(evaluator.audit(request(), undefined, 0).timestamp).toBe(
      "1970-01-01T00:00:00.000Z"
    );

    const next = evaluator.withPolicy(
      createDefaultPolicy({ policyRev: "pv_2", allow: [] })
    );
    expect(next.policyRev).toBe("pv_2");
    expect(evaluator.policyRev).toBe("pv_1");
    expect(evaluator.allows(request())).toBe(true);
    expect(next.allows(request())).toBe(false);
    expect(() =>
      createPolicyEvaluator({ policyRev: "", profiles: [] })
    ).toThrow(ControlError);
  });

  it("provides cache, change and version tracking helpers", () => {
    const policy = createDefaultPolicy();
    expect(policyCacheKey("m1", "p1")).toBe("m1|p1");
    expect(
      isManifestCacheValid(
        { manifestRev: "m1", policyRev: "p1" },
        { manifestRev: "m1", policyRev: "p1" }
      )
    ).toBe(true);
    expect(
      isManifestCacheValid(
        { manifestRev: "m1", policyRev: "p1" },
        { manifestRev: "m2", policyRev: "p1" }
      )
    ).toBe(false);
    expect(
      isManifestCacheValid({}, { manifestRev: "m1", policyRev: "p1" })
    ).toBe(false);

    expect(policyChanged(undefined, policy)).toBe(true);
    expect(policyChanged(policy, clone(policy))).toBe(false);
    expect(
      policyChanged(policy, createDefaultPolicy({ policyRev: "pv_2" }))
    ).toBe(true);
    const sameRev: ControlPolicy = clone(policy);
    sameRev.profiles[0].allow = [];
    expect(policyChanged(policy, sameRev)).toBe(true);

    const tracker = new PolicyVersionTracker();
    expect(tracker.policyRev).toBeUndefined();
    expect(tracker.isUnchanged("pv_1")).toBe(false);
    expect(() => tracker.cacheKey("m1")).toThrow(ControlError);
    expect(tracker.update("pv_1")).toEqual({
      changed: true,
      invalidated: true,
      current: "pv_1",
    });
    expect(tracker.policyRev).toBe("pv_1");
    expect(tracker.isUnchanged("pv_1")).toBe(true);
    expect(tracker.cacheKey("m1")).toBe("m1|pv_1");
    expect(tracker.update("pv_1")).toEqual({
      changed: false,
      invalidated: false,
      previous: "pv_1",
      current: "pv_1",
    });
    expect(tracker.update("pv_2")).toEqual({
      changed: true,
      invalidated: true,
      previous: "pv_1",
      current: "pv_2",
    });
    expect(() => tracker.update("")).toThrow(ControlError);
    expect(() => new PolicyVersionTracker("")).toThrow(ControlError);

    expect(matchPolicyGlob("tier:*", "tier:read")).toBe(true);
    expect(matchPolicyGlob("tier:*", "risk:read")).toBe(false);
    expect(matchPolicyGlob("usage.summary", "usage.summary")).toBe(true);
    expect(matchPolicyGlob(1 as unknown as string, "x")).toBe(false);
  });
});

describe("SAA-6409 protected session permission, env filter and host-control settings", () => {
  function allowAllPolicy(): ControlPolicy {
    return {
      policyRev: "pv_saa6409_all",
      profiles: [{ id: "all", allow: ["*"], deny: [] }],
    };
  }

  const protectedSettingKeys = [
    "general.sessionPermission",
    "sessionPermission",
    "general.commandEnvFilter",
    "commandEnvFilter",
    "general.approvalMode",
    "approvalMode",
    "general.permissionPreset",
    "permissionPreset",
    "general.securityMode",
    "securityMode",
    "general.startWithComputer",
    "startWithComputer",
    "general.closeToTray",
    "closeToTray",
    "general.hostControl",
    "hostControl",
  ];

  it("treats session permission, command env filter, approval and host-control flags as protected keys and ops", () => {
    for (const key of protectedSettingKeys) {
      expect(isProtectedSettingKey(key)).toBe(true);
      expect(isProtectedSettingOp(key)).toBe(true);
    }
  });

  it("denies settings.set on protected keys under an allow-all policy with PROTECTED_SETTING", () => {
    for (const settingKey of [
      "general.sessionPermission",
      "general.commandEnvFilter",
      "general.approvalMode",
    ]) {
      const decision = evaluatePolicy(
        allowAllPolicy(),
        request({
          op: target("settings", "set", { risk: "write", tier: "app" }),
          settingKey,
        })
      );
      expect(decision).toMatchObject({
        allow: false,
        decision: "deny",
        reasonCode: "PROTECTED_SETTING",
        matchedProfiles: [],
      });
    }
  });

  it("keeps benign setting keys and operations unprotected", () => {
    for (const key of [
      "theme",
      "workspace.name",
      "settings.theme",
      "notifications.email",
      "settings.set",
      "keyboard",
      "monkey",
    ]) {
      expect(isProtectedSettingKey(key)).toBe(false);
      expect(isProtectedSettingOp(key)).toBe(false);
    }
  });
});
