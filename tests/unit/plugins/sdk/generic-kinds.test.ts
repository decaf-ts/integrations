/**
 * @module integrations/tests/unit/plugins/sdk/generic-kinds.test
 * @summary Unit coverage for the open contribution-kind contract: the registry
 * seeded with the six base UI kinds plus the eight generic kinds, inert
 * handling of unknown kinds, known/inert partitioning, disposer restoration,
 * and the round-trip shape of every generic contribution factory.
 */

import type { AnyPluginContribution } from "../../../../src/plugins/sdk";
import {
  GENERIC_CONTRIBUTION_KINDS,
  PLUGIN_CONTRIBUTION_KINDS,
  createGenericKindRegistry,
  defineBoardColumn,
  defineBoardSource,
  defineChatCard,
  defineCommand,
  defineInspectorTab,
  defineSettingsSection,
  defineStatusItem,
  defineToolbarAction,
  genericKindDefinitions,
  isGenericContribution,
  isGenericContributionKind,
} from "../../../../src/plugins/sdk";

describe("createGenericKindRegistry", () => {
  it("knows the six base kinds plus the eight generic kinds", () => {
    const registry = createGenericKindRegistry();

    expect(registry.kinds()).toHaveLength(14);
    for (const kind of PLUGIN_CONTRIBUTION_KINDS) {
      expect(registry.has(kind)).toBe(true);
    }
    for (const kind of GENERIC_CONTRIBUTION_KINDS) {
      expect(registry.has(kind)).toBe(true);
    }
    expect(registry.resolve("command")).toMatchObject({ kind: "command" });
  });

  it("reports unknown kinds as inert instead of throwing", () => {
    const registry = createGenericKindRegistry();

    expect(registry.isInert("mystery-kind")).toBe(true);
    expect(registry.has("mystery-kind")).toBe(false);
    expect(registry.resolve("mystery-kind")).toBeUndefined();
    expect(registry.isInert("command")).toBe(false);
    expect(registry.isInert("panel")).toBe(false);
  });

  it("partitions contributions into known and inert groups", () => {
    const registry = createGenericKindRegistry();
    const contributions: AnyPluginContribution[] = [
      { kind: "panel", id: "panel.known", slot: "sidebar" },
      { kind: "command", id: "command.known", data: { title: "Known" } },
      { kind: "mystery-kind", id: "mystery", data: {} },
    ];

    const { known, inert } = registry.partition(contributions);

    expect(known.map((entry) => entry.id)).toEqual([
      "panel.known",
      "command.known",
    ]);
    expect(inert.map((entry) => entry.id)).toEqual(["mystery"]);
  });

  it("restores prior state when a single registration is disposed", () => {
    const registry = createGenericKindRegistry();
    const before = registry.resolve("command");

    const dispose = registry.register({
      kind: "command",
      description: "overridden",
      base: false,
    });

    expect(registry.resolve("command")).toMatchObject({
      description: "overridden",
    });

    dispose();
    expect(registry.resolve("command")).toEqual(before);

    const addDispose = registry.register({ kind: "custom-kind" });
    expect(registry.has("custom-kind")).toBe(true);
    addDispose();
    expect(registry.has("custom-kind")).toBe(false);
  });

  it("is idempotent when a disposer runs more than once", () => {
    const registry = createGenericKindRegistry();
    const dispose = registry.register({ kind: "custom-kind" });

    dispose();
    expect(() => dispose()).not.toThrow();
    expect(registry.has("custom-kind")).toBe(false);
  });

  it("restores every prior entry when registerMany is disposed", () => {
    const registry = createGenericKindRegistry();
    const previousCommand = registry.resolve("command");

    const dispose = registry.registerMany([
      { kind: "command", description: "batch-override", base: false },
      { kind: "batch-kind-a" },
      { kind: "batch-kind-b" },
    ]);

    expect(registry.resolve("command")).toMatchObject({
      description: "batch-override",
    });
    expect(registry.has("batch-kind-a")).toBe(true);
    expect(registry.has("batch-kind-b")).toBe(true);

    dispose();
    expect(registry.resolve("command")).toEqual(previousCommand);
    expect(registry.has("batch-kind-a")).toBe(false);
    expect(registry.has("batch-kind-b")).toBe(false);
  });
});

describe("genericKindDefinitions", () => {
  it("returns one non-base definition per generic kind", () => {
    const definitions = genericKindDefinitions();

    expect(definitions).toHaveLength(GENERIC_CONTRIBUTION_KINDS.length);
    expect(definitions.map((definition) => definition.kind)).toEqual([
      ...GENERIC_CONTRIBUTION_KINDS,
    ]);
    for (const definition of definitions) {
      expect(definition.base).toBe(false);
      expect(typeof definition.description).toBe("string");
      expect(definition.description?.length).toBeGreaterThan(0);
    }
  });
});

describe("generic contribution factories round-trip", () => {
  const command = defineCommand({
    id: "cmd.run",
    pluginId: "plugin-a",
    order: 3,
    title: "Run",
    category: "Build",
    icon: "play",
    shortcut: "R",
    handler: "run",
  });
  const settings = defineSettingsSection({
    id: "settings.general",
    title: "General",
    component: "GeneralSettings",
  });
  const inspector = defineInspectorTab({
    id: "inspector.props",
    title: "Properties",
    component: "PropsTab",
    scope: ["node"],
  });
  const boardSource = defineBoardSource({
    id: "board.git",
    title: "Git",
    provider: "git",
  });
  const boardColumn = defineBoardColumn({
    id: "col.todo",
    title: "Todo",
    sourceId: "board.git",
  });
  const toolbarAction = defineToolbarAction({
    id: "toolbar.save",
    title: "Save",
    icon: "save",
    commandId: "cmd.run",
  });
  const statusItem = defineStatusItem({
    id: "status.branch",
    title: "Branch",
    severity: "info",
  });
  const chatCard = defineChatCard({
    id: "card.diff",
    title: "Diff",
    renderer: "diff",
    fallbackText: "No diff",
  });

  const table: Array<[string, AnyPluginContribution, Record<string, unknown>]> = [
    [
      "command",
      command,
      {
        title: "Run",
        category: "Build",
        icon: "play",
        shortcut: "R",
        handler: "run",
      },
    ],
    [
      "settingsSection",
      settings,
      { title: "General", component: "GeneralSettings" },
    ],
    [
      "inspectorTab",
      inspector,
      { title: "Properties", component: "PropsTab", scope: ["node"] },
    ],
    ["boardSource", boardSource, { title: "Git", provider: "git" }],
    ["boardColumn", boardColumn, { title: "Todo", sourceId: "board.git" }],
    [
      "toolbarAction",
      toolbarAction,
      { title: "Save", icon: "save", commandId: "cmd.run" },
    ],
    ["statusItem", statusItem, { title: "Branch", severity: "info" }],
    [
      "chatCard",
      chatCard,
      { title: "Diff", renderer: "diff", fallbackText: "No diff" },
    ],
  ];

  it.each(table)(
    "defines a %s contribution with kind, id, and data payload",
    (kind, contribution, data) => {
      expect(contribution.kind).toBe(kind);
      expect(typeof contribution.id).toBe("string");
      expect(contribution.id.length).toBeGreaterThan(0);
      expect(contribution.data).toEqual(data);
      expect(contribution.data).not.toHaveProperty("id");
      expect(contribution.data).not.toHaveProperty("kind");
    }
  );

  it("hoists pluginId and order out of the data payload", () => {
    expect(command).toMatchObject({
      kind: "command",
      id: "cmd.run",
      pluginId: "plugin-a",
      order: 3,
    });
    expect(command.data).not.toHaveProperty("pluginId");
    expect(command.data).not.toHaveProperty("order");
  });

  it("recognizes every generic contribution and rejects base and junk", () => {
    for (const [, contribution] of table) {
      expect(isGenericContribution(contribution)).toBe(true);
    }

    expect(
      isGenericContribution({ kind: "panel", id: "panel", slot: "sidebar" })
    ).toBe(false);
    expect(
      isGenericContribution({ kind: "page", id: "/page", path: "/page" })
    ).toBe(false);

    const junk: unknown[] = [
      null,
      undefined,
      "command",
      42,
      {},
      { kind: "command" },
      { id: "missing-kind" },
      { kind: "unknown-kind", id: "unknown" },
    ];
    for (const value of junk) {
      expect(isGenericContribution(value)).toBe(false);
    }
  });

  it("recognizes generic kind strings", () => {
    for (const kind of GENERIC_CONTRIBUTION_KINDS) {
      expect(isGenericContributionKind(kind)).toBe(true);
    }
    expect(isGenericContributionKind("panel")).toBe(false);
    expect(isGenericContributionKind("mystery-kind")).toBe(false);
  });
});
