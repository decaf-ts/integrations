import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  ControlRegistry,
  DEFAULT_CONTROL_LIMITS,
  DCP_VERSION,
  assertValidManifest,
  assertValidSurfaceDescriptor,
  buildControlManifest,
  computeManifestRev,
  createControlRegistry,
  createControlServerDescriptor,
  createDefaultPolicy,
  isKnownChannel,
  isManifestUnchanged,
  manifestCacheKey,
  normalizeLimits,
  projectManifest,
  validateManifest,
  validateSurfaceDescriptor,
} from "../../../src/control";
import type {
  ControlManifest,
  ControlOpDescriptor,
  ControlServerDescriptor,
  ControlSurfaceDescriptor,
} from "../../../src/control";

const server: ControlServerDescriptor = createControlServerDescriptor({
  name: "control",
  plugin: "control",
  version: "1.0.0",
  deployment: "local",
});

const argsSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function op(overrides: Partial<ControlOpDescriptor> = {}): ControlOpDescriptor {
  return {
    kind: "execute",
    risk: "read",
    tier: "read",
    version: 1,
    summary: "Summary",
    args: argsSchema,
    ...overrides,
  };
}

function surface(
  id: string,
  overrides: Partial<ControlSurfaceDescriptor> = {}
): ControlSurfaceDescriptor {
  return { id, version: 1, ...overrides };
}

const noop = () => null;

describe("control manifest validation and hashing", () => {
  it("normalizes limits and enforces protocol maximums", () => {
    expect(normalizeLimits()).toEqual(DEFAULT_CONTROL_LIMITS);
    expect(normalizeLimits({ maxBatchSteps: 4 })).toEqual({
      ...DEFAULT_CONTROL_LIMITS,
      maxBatchSteps: 4,
    });
    expect(normalizeLimits({ ...DEFAULT_CONTROL_LIMITS })).toEqual(
      DEFAULT_CONTROL_LIMITS
    );

    for (const key of [
      "maxBatchSteps",
      "maxSchemaBytes",
      "maxWaitMs",
      "maxResultBytes",
    ] as const) {
      expect(() => normalizeLimits({ [key]: 0 })).toThrow(ControlError);
      expect(() => normalizeLimits({ [key]: -1 })).toThrow(ControlError);
      expect(() => normalizeLimits({ [key]: 1.5 })).toThrow(ControlError);
      expect(() => normalizeLimits({ [key]: DEFAULT_CONTROL_LIMITS[key] + 1 })).toThrow(
        ControlError
      );
      expect(normalizeLimits({ [key]: DEFAULT_CONTROL_LIMITS[key] })[key]).toBe(
        DEFAULT_CONTROL_LIMITS[key]
      );
    }

    expect(isKnownChannel("tool")).toBe(true);
    expect(isKnownChannel("command")).toBe(true);
    expect(isKnownChannel("voice")).toBe(true);
    expect(isKnownChannel("desktop")).toBe(false);
    expect(isKnownChannel(1)).toBe(false);
  });

  it("generates deterministic manifests and stable manifestRev hashes", () => {
    const surfaceA = surface("a", {
      title: "A",
      ops: { two: op({ summary: "Two" }), one: op({ summary: "One" }) },
    });
    const surfaceB = surface("b", {
      ops: { run: op() },
    });

    const first = buildControlManifest({
      server,
      surfaces: [surfaceA, surfaceB],
      policyRev: "pv_1",
      generatedAt: "2024-01-01T00:00:00.000Z",
    });
    const second = buildControlManifest({
      server,
      surfaces: [
        surfaceB,
        surface("a", {
          title: "A",
          ops: { one: op({ summary: "One" }), two: op({ summary: "Two" }) },
        }),
      ],
      policyRev: "pv_9",
      generatedAt: "2025-06-01T12:00:00.000Z",
    });

    expect(first.v).toBe(DCP_VERSION);
    expect(first.manifestRev).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.manifestRev).toBe(second.manifestRev);
    expect(first.manifestRev).toBe(
      computeManifestRev({
        v: first.v,
        server: first.server,
        surfaces: first.surfaces,
        limits: first.limits,
      })
    );
    expect(first.surfaces.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(first.surfaces[0].ops && Object.keys(first.surfaces[0].ops)).toEqual([
      "one",
      "two",
    ]);
    expect(first.policyRev).toBe("pv_1");
    expect(first.generatedAt).toBe("2024-01-01T00:00:00.000Z");
    expect(first.limits).toEqual(DEFAULT_CONTROL_LIMITS);
    expect(validateManifest(first, { verifyHash: true }).valid).toBe(true);

    const changedSummary = buildControlManifest({
      server,
      surfaces: [
        surface("a", {
          title: "A",
          ops: { two: op({ summary: "Changed" }), one: op({ summary: "One" }) },
        }),
        surfaceB,
      ],
    });
    expect(changedSummary.manifestRev).not.toBe(first.manifestRev);

    const changedLimits = buildControlManifest({
      server,
      surfaces: [surfaceA, surfaceB],
      limits: { maxResultBytes: 1024 },
    });
    expect(changedLimits.manifestRev).not.toBe(first.manifestRev);

    const changedServer = buildControlManifest({
      server: { ...server, version: "2.0.0" },
      surfaces: [surfaceA, surfaceB],
    });
    expect(changedServer.manifestRev).not.toBe(first.manifestRev);

    const withDate = buildControlManifest({
      server,
      surfaces: [],
      generatedAt: new Date("2024-02-03T04:05:06.000Z"),
    });
    expect(withDate.generatedAt).toBe("2024-02-03T04:05:06.000Z");
    const withDefaultDate = buildControlManifest({ server, surfaces: [] });
    expect(Number.isNaN(Date.parse(withDefaultDate.generatedAt))).toBe(false);
  });

  it("validates surface descriptors and all nested op/query/event fields", () => {
    expect(validateSurfaceDescriptor(surface("valid")).valid).toBe(true);
    expect(
      validateSurfaceDescriptor(
        surface("valid", {
          title: "Valid",
          provider: "local",
          tier: "read",
          localDeploymentOnly: false,
          requiresDesktopSession: false,
          tags: ["one"],
          ops: {
            run: op({
              result: "Result",
              command: false,
              backing: { type: "workflow" },
              fallback: true,
              tags: ["t"],
              requiresApproval: false,
            }),
          },
          queries: {
            list: {
              version: 1,
              summary: "List",
              view: ["summary"],
              args: argsSchema,
              result: "Row[]",
            },
          },
          events: {
            changed: {
              version: 1,
              summary: "Changed",
              payload: { type: "object" },
              risk: "read",
              tier: "read",
              tags: ["e"],
            },
          },
        })
      ).valid
    ).toBe(true);

    const baseline = validateSurfaceDescriptor({});
    expect(baseline.valid).toBe(false);
    expect(baseline.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["$.id", "$.version"])
    );

    const invalidSurface = validateSurfaceDescriptor({
      id: "Bad",
      title: 1,
      version: 0,
      provider: 1,
      tier: "bogus",
      localDeploymentOnly: "yes",
      requiresDesktopSession: 1,
      tags: [""],
      ops: [],
      queries: [],
      events: [],
    });
    expect(invalidSurface.valid).toBe(false);
    expect(invalidSurface.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.id",
        "$.title",
        "$.version",
        "$.provider",
        "$.tier",
        "$.localDeploymentOnly",
        "$.requiresDesktopSession",
        "$.tags",
        "$.ops",
        "$.queries",
        "$.events",
      ])
    );

    expect(
      validateSurfaceDescriptor(surface("s", { ops: { run: "nope" as unknown as ControlOpDescriptor } }))
        .valid
    ).toBe(false);
    expect(validateSurfaceDescriptor(surface("s", { ops: { run: {} as ControlOpDescriptor } })).errors.map(
      (issue) => issue.path
    )).toEqual(
      expect.arrayContaining([
        "$.ops.run.kind",
        "$.ops.run.risk",
        "$.ops.run.tier",
        "$.ops.run.version",
        "$.ops.run.summary",
        "$.ops.run.args",
      ])
    );

    const invalidOp = validateSurfaceDescriptor(
      surface("s", {
        ops: {
          run: op({
            risk: "Admin",
            tier: "bogus",
            version: 0,
            summary: "",
            args: { type: "object" },
            result: "",
            command: { name: "", title: "" },
            phrases: [""],
            backing: { type: "" },
            fallback: false as unknown as true,
            tags: [""],
            requiresApproval: "yes" as unknown as boolean,
          }),
        },
      })
    );
    expect(invalidOp.valid).toBe(false);
    expect(invalidOp.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.ops.run.risk",
        "$.ops.run.tier",
        "$.ops.run.version",
        "$.ops.run.summary",
        "$.ops.run.args.additionalProperties",
        "$.ops.run.result",
        "$.ops.run.command.name",
        "$.ops.run.command.title",
        "$.ops.run.phrases",
        "$.ops.run.backing.type",
        "$.ops.run.fallback",
        "$.ops.run.tags",
        "$.ops.run.requiresApproval",
      ])
    );

    expect(
      validateSurfaceDescriptor(
        surface("s", {
          ops: { run: op({ args: { type: "bogus", additionalProperties: false } }) },
        })
      ).errors
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "$.ops.run.args.type",
          message: expect.stringContaining("type"),
        }),
      ])
    );

    const invalidQuery = validateSurfaceDescriptor(
      surface("s", {
        queries: {
          q: {
            version: 0,
            summary: 1 as unknown as string,
            view: [""],
            args: { type: "object" },
            result: "",
            risk: "Bad",
            tier: "bogus",
            tags: [""],
            backing: "nope" as unknown as Record<string, unknown>,
          },
        },
      })
    );
    expect(invalidQuery.valid).toBe(false);
    expect(invalidQuery.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.queries.q.version",
        "$.queries.q.summary",
        "$.queries.q.view",
        "$.queries.q.args.additionalProperties",
        "$.queries.q.result",
        "$.queries.q.risk",
        "$.queries.q.tier",
        "$.queries.q.tags",
        "$.queries.q.backing",
      ])
    );

    const invalidEvent = validateSurfaceDescriptor(
      surface("s", {
        events: {
          e: {
            version: 0,
            summary: 1 as unknown as string,
            payload: "",
            risk: "Bad",
            tier: "bogus",
            tags: [""],
          },
        },
      })
    );
    expect(invalidEvent.valid).toBe(false);
    expect(invalidEvent.errors.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.events.e.version",
        "$.events.e.summary",
        "$.events.e.payload",
        "$.events.e.risk",
        "$.events.e.tier",
        "$.events.e.tags",
      ])
    );

    const oversized = validateSurfaceDescriptor(
      surface("s", { ops: { run: op() } }),
      "$",
      { maxSchemaBytes: 10 }
    );
    expect(oversized.valid).toBe(false);
    expect(oversized.errors[0].message).toContain("maxSchemaBytes");

    expect(() => assertValidSurfaceDescriptor(surface("s", { ops: { run: op() } }))).not.toThrow();
    expect(() => assertValidSurfaceDescriptor({ id: "Bad", version: 0 })).toThrow(
      ControlError
    );
  });

  it("validates complete manifests and verifies hashes on request", () => {
    const manifest = buildControlManifest({
      server,
      surfaces: [surface("a", { ops: { run: op() } })],
    });
    expect(validateManifest(manifest).valid).toBe(true);
    expect(validateManifest(manifest, { verifyHash: true }).valid).toBe(true);
    expect(isManifestUnchanged(undefined, manifest)).toBe(false);
    expect(
      isManifestUnchanged(
        { manifestRev: manifest.manifestRev, policyRev: manifest.policyRev },
        { manifestRev: manifest.manifestRev, policyRev: manifest.policyRev }
      )
    ).toBe(true);
    expect(
      isManifestUnchanged(
        { manifestRev: manifest.manifestRev, policyRev: "other" },
        { manifestRev: manifest.manifestRev, policyRev: manifest.policyRev }
      )
    ).toBe(false);
    expect(manifestCacheKey("m", "p")).toBe("m|p");

    const tampered = JSON.parse(JSON.stringify(manifest)) as ControlManifest;
    tampered.manifestRev = `sha256:${"0".repeat(64)}`;
    expect(validateManifest(tampered).valid).toBe(true);
    const hashCheck = validateManifest(tampered, { verifyHash: true });
    expect(hashCheck.valid).toBe(false);
    expect(
      hashCheck.errors.some((issue) => issue.path === "$.manifestRev")
    ).toBe(true);

    const badVersion = JSON.parse(JSON.stringify(manifest)) as ControlManifest;
    badVersion.v = "dcp-2" as ControlManifest["v"];
    const versionResult = validateManifest(badVersion);
    expect(versionResult.valid).toBe(false);
    expect(versionResult.errors[0]).toMatchObject({
      path: "$.v",
      code: "VERSION_UNSUPPORTED",
    });
    let thrown: unknown;
    try {
      assertValidManifest(badVersion);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VERSION_UNSUPPORTED");

    const broken = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
    broken.server = { name: "", plugin: "", version: "", deployment: "" };
    broken.manifestRev = "not-a-hash";
    broken.policyRev = "";
    broken.generatedAt = "not-a-date";
    broken.limits = { maxBatchSteps: 0, maxSchemaBytes: 65537 };
    broken.surfaces = [
      { id: "dup", version: 1 },
      { id: "dup", version: 1 },
    ];
    const brokenResult = validateManifest(broken);
    expect(brokenResult.valid).toBe(false);
    const brokenPaths = brokenResult.errors.map((issue) => issue.path);
    expect(brokenPaths).toEqual(
      expect.arrayContaining([
        "$.server.name",
        "$.server.plugin",
        "$.server.version",
        "$.server.deployment",
        "$.manifestRev",
        "$.policyRev",
        "$.generatedAt",
        "$.limits.maxBatchSteps",
        "$.limits.maxSchemaBytes",
        "$.limits.maxWaitMs",
        "$.limits.maxResultBytes",
        "$.surfaces[1].id",
      ])
    );

    const notArray = { ...manifest, surfaces: "nope" };
    expect(validateManifest(notArray).valid).toBe(false);
    expect(assertValidManifest(manifest, { verifyHash: true })).toBeUndefined();
    expect(() => assertValidManifest(tampered, { verifyHash: true })).toThrow(
      ControlError
    );
  });
});

describe("control registry and manifest projection", () => {
  function createFixture() {
    const registry = createControlRegistry({ server });
    const handlers = {
      ops: {
        summary: noop,
        publish: noop,
        admin: noop,
        advanced: noop,
      },
      queries: { list: noop },
      events: { changed: noop },
    };
    registry.registerSurface(
      surface("usage", {
        title: "Usage",
        tags: ["billing"],
        ops: {
          summary: op({
            summary: "Cost summary",
            result: "UsageSummary",
            command: { name: "usage-summary", title: "Usage Summary" },
            phrases: ["show usage"],
            tags: ["summary-tag"],
          }),
          publish: op({
            risk: "write",
            tier: "app",
            summary: "Publish",
          }),
          admin: op({
            risk: "admin",
            tier: "admin",
            summary: "Admin",
          }),
          advanced: op({
            summary: "Advanced",
            backing: { type: "workflow", workflowId: "wf-1" },
            fallback: true,
            requiresApproval: true,
            tags: ["internal"],
          }),
        },
        queries: {
          list: {
            version: 1,
            summary: "List usage",
            view: ["summary", "full"],
            args: argsSchema,
            result: "Usage[]",
            backing: { type: "query", query: "usage.list" },
          },
        },
        events: {
          changed: {
            version: 1,
            summary: "Usage changed",
            payload: { type: "object" },
          },
        },
      }),
      handlers
    );
    registry.registerSurface(
      surface("inbox", {
        tier: "read",
        ops: {
          list: op({
            summary: "Inbox list",
            command: { name: "inbox", title: "Inbox" },
            phrases: ["list inbox"],
          }),
        },
      }),
      { ops: { list: noop } }
    );
    registry.registerSurface(
      surface("creator", {
        tier: "read",
        ops: {
          approve: op({ risk: "write", tier: "app", summary: "Approve" }),
          list: op({ summary: "Creator list" }),
        },
      }),
      { ops: { approve: noop, list: noop } }
    );
    registry.registerSurface(
      surface("desktop", {
        tier: "read",
        requiresDesktopSession: true,
        ops: { launch: op() },
      }),
      { ops: { launch: noop } }
    );
    return registry;
  }

  it("projects compact manifests by default, omitting denied ops and args", () => {
    const registry = createFixture();
    const policy = createDefaultPolicy();
    const result = registry.describe({
      policy,
      generatedAt: "2024-03-01T00:00:00.000Z",
    });
    expect(result).not.toHaveProperty("unchanged");
    const manifest = result as ControlManifest;
    expect(manifest.v).toBe(DCP_VERSION);
    expect(manifest.policyRev).toBe("pv_1");
    expect(manifest.generatedAt).toBe("2024-03-01T00:00:00.000Z");
    expect(manifest.surfaces.map((entry) => entry.id)).toEqual([
      "creator",
      "desktop",
      "inbox",
      "usage",
    ]);

    const usage = manifest.surfaces.find((entry) => entry.id === "usage");
    expect(usage?.ops && Object.keys(usage.ops)).toEqual([
      "advanced",
      "publish",
      "summary",
    ]);
    expect(usage?.ops?.admin).toBeUndefined();
    const summary = usage?.ops?.summary;
    expect(Object.keys(summary ?? {}).sort()).toEqual([
      "kind",
      "risk",
      "summary",
      "tier",
      "version",
    ]);
    expect(summary?.args).toBeUndefined();
    expect(summary?.result).toBeUndefined();
    expect(summary?.command).toBeUndefined();
    expect(summary?.phrases).toBeUndefined();
    expect(summary?.tags).toBeUndefined();
    expect(summary?.requiresApproval).toBeUndefined();

    const creators = manifest.surfaces.find((entry) => entry.id === "creator");
    expect(creators?.ops && Object.keys(creators.ops)).toEqual(["list"]);
    expect(creators?.ops?.approve).toBeUndefined();

    const usageQuery = usage?.queries?.list;
    expect(Object.keys(usageQuery ?? {}).sort()).toEqual([
      "summary",
      "version",
      "view",
    ]);
    expect(usageQuery?.args).toBeUndefined();
    expect(usageQuery?.result).toBeUndefined();
    expect(usageQuery?.backing).toBeUndefined();
    expect(usage?.events?.changed).toEqual({
      version: 1,
      summary: "Usage changed",
    });
  });

  it("projects schema detail with args, results and bindings", () => {
    const registry = createFixture();
    const policy = createDefaultPolicy();
    const manifest = registry.describe({
      policy,
      detail: "schema",
      generatedAt: "2024-03-01T00:00:00.000Z",
    }) as ControlManifest;
    const usage = manifest.surfaces.find((entry) => entry.id === "usage");
    const summary = usage?.ops?.summary;
    expect(summary?.args).toEqual(argsSchema);
    expect(summary?.result).toBe("UsageSummary");
    expect(summary?.command).toEqual({
      name: "usage-summary",
      title: "Usage Summary",
    });
    expect(summary?.phrases).toBeUndefined();
    expect(summary?.tags).toBeUndefined();

    const advanced = usage?.ops?.advanced;
    expect(advanced?.backing).toEqual({ type: "workflow", workflowId: "wf-1" });
    expect(advanced?.fallback).toBe(true);
    expect(advanced?.requiresApproval).toBe(true);

    expect(usage?.queries?.list).toMatchObject({
      version: 1,
      summary: "List usage",
      view: ["summary", "full"],
      args: argsSchema,
      result: "Usage[]",
      backing: { type: "query", query: "usage.list" },
    });
    expect(usage?.events?.changed).toEqual({
      version: 1,
      summary: "Usage changed",
      payload: { type: "object" },
    });

    const inbox = manifest.surfaces.find((entry) => entry.id === "inbox");
    expect(inbox?.ops?.list?.command).toEqual({
      name: "inbox",
      title: "Inbox",
    });
    expect(inbox?.ops?.list?.phrases).toEqual(["list inbox"]);

    const desktop = manifest.surfaces.find((entry) => entry.id === "desktop");
    expect(desktop?.requiresDesktopSession).toBe(true);
    expect(desktop?.ops?.launch?.args).toEqual(argsSchema);
  });

  it("projects full detail and strips command/phrases when channels deny them", () => {
    const registry = createFixture();
    const policy = createDefaultPolicy();
    const manifest = registry.describe({
      policy,
      detail: "full",
      generatedAt: "2024-03-01T00:00:00.000Z",
    }) as ControlManifest;
    const usage = manifest.surfaces.find((entry) => entry.id === "usage");
    expect(usage?.ops?.summary).toMatchObject({
      summary: "Cost summary",
      result: "UsageSummary",
      command: { name: "usage-summary", title: "Usage Summary" },
      tags: ["summary-tag"],
    });
    expect(usage?.ops?.summary?.phrases).toBeUndefined();
    expect(usage?.ops?.advanced).toMatchObject({
      tags: ["internal"],
      backing: { type: "workflow", workflowId: "wf-1" },
      fallback: true,
      requiresApproval: true,
    });
    const inbox = manifest.surfaces.find((entry) => entry.id === "inbox");
    expect(inbox?.ops?.list).toMatchObject({
      command: { name: "inbox", title: "Inbox" },
      phrases: ["list inbox"],
    });

    const restrictive = createDefaultPolicy({
      commandAllow: [],
      voiceAllow: [],
    });
    const strippedFull = registry.describe({
      policy: restrictive,
      detail: "full",
    }) as ControlManifest;
    const strippedUsage = strippedFull.surfaces.find(
      (entry) => entry.id === "usage"
    );
    expect(strippedUsage?.ops?.summary?.command).toBeUndefined();
    expect(strippedUsage?.ops?.summary?.phrases).toBeUndefined();
    const strippedInbox = strippedFull.surfaces.find(
      (entry) => entry.id === "inbox"
    );
    expect(strippedInbox?.ops?.list?.command).toBeUndefined();
    expect(strippedInbox?.ops?.list?.phrases).toBeUndefined();

    const strippedSchema = registry.describe({
      policy: restrictive,
      detail: "schema",
    }) as ControlManifest;
    const schemaInbox = strippedSchema.surfaces.find(
      (entry) => entry.id === "inbox"
    );
    expect(schemaInbox?.ops?.list?.args).toEqual(argsSchema);
    expect(schemaInbox?.ops?.list?.command).toBeUndefined();
    expect(schemaInbox?.ops?.list?.phrases).toBeUndefined();
  });

  it("filters projections by surface, prefix, tags, channel and scope", () => {
    const registry = createFixture();
    const policy = createDefaultPolicy();
    const bySurface = registry.describe({
      policy,
      surface: "usage",
    }) as ControlManifest;
    expect(bySurface.surfaces.map((entry) => entry.id)).toEqual(["usage"]);

    const byPrefix = registry.describe({
      policy,
      prefix: "inbox",
    }) as ControlManifest;
    expect(byPrefix.surfaces.map((entry) => entry.id)).toEqual(["inbox"]);

    const byTags = registry.describe({
      policy,
      tags: ["internal"],
    }) as ControlManifest;
    expect(byTags.surfaces.map((entry) => entry.id)).toEqual(["usage"]);
    expect(Object.keys(byTags.surfaces[0].ops ?? {})).toEqual(["advanced"]);
    expect(byTags.surfaces[0].queries).toEqual({});
    expect(byTags.surfaces[0].events).toEqual({});

    const voice = registry.describe({
      policy,
      channel: "voice",
    }) as ControlManifest;
    expect(voice.surfaces.map((entry) => entry.id)).toEqual(["inbox"]);
    expect(Object.keys(voice.surfaces[0].ops ?? {})).toEqual(["list"]);

    const scopedPolicy = {
      policyRev: "pv_scoped",
      profiles: [
        {
          id: "alice-only",
          allow: ["tier:read"],
          deny: [],
          scopes: { user: "alice" },
        },
      ],
    };
    const alice = registry.describe({
      policy: scopedPolicy,
      principal: "alice",
    }) as ControlManifest;
    expect(alice.surfaces.length).toBeGreaterThan(0);
    const bob = registry.describe({
      policy: scopedPolicy,
      principal: "bob",
    }) as ControlManifest;
    expect(bob.surfaces).toEqual([]);
  });

  it("returns unchanged when manifestRev and policyRev both match", () => {
    const registry = createFixture();
    const policy = createDefaultPolicy();
    const first = registry.describe({
      policy,
      generatedAt: "2024-03-01T00:00:00.000Z",
    }) as ControlManifest;
    expect("manifestRev" in first).toBe(true);

    const unchanged = registry.describe({
      policy,
      manifestRev: first.manifestRev,
      policyRev: policy.policyRev,
    });
    expect(unchanged).toEqual({
      unchanged: true,
      manifestRev: first.manifestRev,
      policyRev: policy.policyRev,
    });

    const policyMismatch = registry.describe({
      policy,
      manifestRev: first.manifestRev,
      policyRev: "pv_other",
    });
    expect(policyMismatch).not.toHaveProperty("unchanged");
    const manifestMismatch = registry.describe({
      policy,
      manifestRev: `sha256:${"1".repeat(64)}`,
      policyRev: policy.policyRev,
    });
    expect(manifestMismatch).not.toHaveProperty("unchanged");
  });

  it("registers, looks up, lists, disposes and clears surfaces", () => {
    const registry = createControlRegistry({
      server: createControlServerDescriptor({
        name: "srv",
        plugin: "plugin",
        version: "2.0.0",
        deployment: "local",
      }),
      now: () => new Date("2024-01-01T00:00:00.000Z"),
      limits: { maxBatchSteps: 4 },
    });
    expect(registry).toBeInstanceOf(ControlRegistry);
    expect(registry.size).toBe(0);
    expect(registry.getLimits()).toEqual({
      ...DEFAULT_CONTROL_LIMITS,
      maxBatchSteps: 4,
    });

    const alpha = surface("alpha", {
      ops: { open: op() },
      queries: { list: { version: 1 } },
      events: { changed: { version: 1 } },
    });
    const alphaHandlers = {
      ops: { open: noop },
      queries: { list: noop },
      events: { changed: noop },
    };
    const disposeAlpha = registry.registerSurface(alpha, alphaHandlers);
    registry.registerSurface(surface("zeta", { ops: { run: op() } }), {
      ops: { run: noop },
    });
    expect(registry.size).toBe(2);
    expect(registry.hasSurface("alpha")).toBe(true);
    expect(registry.getSurface("alpha")?.descriptor.id).toBe("alpha");
    expect(registry.getSurface("missing")).toBeUndefined();
    expect(registry.listSurfaces().map((entry) => entry.descriptor.id)).toEqual([
      "alpha",
      "zeta",
    ]);

    expect(registry.getOp("alpha", "open")).toMatchObject({
      surface: alpha,
      name: "open",
      fullName: "alpha.open",
      handler: noop,
    });
    expect(registry.getOp("alpha", "missing")).toBeUndefined();
    expect(registry.getQuery("alpha", "list")?.fullName).toBe("alpha.list");
    expect(registry.getQuery("alpha", "missing")).toBeUndefined();
    expect(registry.getEvent("alpha", "changed")?.fullName).toBe(
      "alpha.changed"
    );
    expect(registry.getEvent("alpha", "missing")).toBeUndefined();

    const manifest = registry.buildManifest({ policyRev: "pv_9" });
    expect(manifest.generatedAt).toBe("2024-01-01T00:00:00.000Z");
    expect(manifest.policyRev).toBe("pv_9");
    expect(manifest.surfaces.map((entry) => entry.id)).toEqual([
      "alpha",
      "zeta",
    ]);
    expect(registry.currentManifestRev()).toBe(
      registry.buildManifest({ generatedAt: "2030-01-01T00:00:00.000Z" })
        .manifestRev
    );

    disposeAlpha();
    expect(registry.hasSurface("alpha")).toBe(false);
    disposeAlpha();
    registry.registerSurface(alpha, alphaHandlers);
    disposeAlpha();
    expect(registry.hasSurface("alpha")).toBe(true);
    expect(registry.unregisterSurface("alpha")).toBe(true);
    expect(registry.unregisterSurface("alpha")).toBe(false);
    expect(registry.unregisterSurface("zeta")).toBe(true);
    expect(registry.size).toBe(0);

    registry.registerSurface(alpha, alphaHandlers);
    registry.clear();
    expect(registry.size).toBe(0);

    expect(createControlServerDescriptor()).toEqual({
      name: "control",
      plugin: "control",
      version: "1.0.0",
      deployment: "local",
    });
    expect(() => createControlServerDescriptor({ name: "" })).toThrow(
      ControlError
    );
    expect(() =>
      createControlRegistry({ server: {} as ControlServerDescriptor })
    ).toThrow(ControlError);
    expect(() =>
      registry.describe({} as unknown as Parameters<ControlRegistry["describe"]>[0])
    ).toThrow(ControlError);
  });

  it("rejects duplicate surfaces and missing or extra handlers", () => {
    const registry = createControlRegistry({ server });
    registry.registerSurface(surface("dup", { ops: { run: op() } }), {
      ops: { run: noop },
    });
    let conflict: unknown;
    try {
      registry.registerSurface(surface("dup", { ops: { run: op() } }), {
        ops: { run: noop },
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ControlError);
    expect((conflict as ControlError).controlCode).toBe("CONFLICT");
    expect(registry.size).toBe(1);

    expect(() =>
      registry.registerSurface(surface("missing-op", { ops: { run: op() } }), {})
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface(surface("extra-op"), {
        ops: { ghost: noop },
      })
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface(
        surface("missing-query", { queries: { list: { version: 1 } } }),
        {}
      )
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface(surface("extra-query"), {
        queries: { ghost: noop },
      })
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface(
        surface("missing-event", { events: { changed: { version: 1 } } }),
        {}
      )
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface(surface("extra-event"), {
        events: { ghost: noop },
      })
    ).toThrow(ControlError);
    expect(() =>
      registry.registerSurface({ id: "Bad", version: 0 })
    ).toThrow(ControlError);
    expect(registry.size).toBe(1);
  });

  it("rejects unknown projection detail levels", () => {
    const registry = createFixture();
    const manifest = registry.buildManifest({ generatedAt: "2024-01-01T00:00:00.000Z" });
    expect(() =>
      projectManifest(manifest, {
        policy: createDefaultPolicy(),
        detail: "verbose" as unknown as "compact",
      })
    ).toThrow(ControlError);
  });
});
