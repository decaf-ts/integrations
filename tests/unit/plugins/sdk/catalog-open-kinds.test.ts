/**
 * @module integrations/tests/unit/plugins/sdk/catalog-open-kinds.test
 * @summary Unit coverage for the authoring catalog's open-kind support: base
 * kinds still group into their typed arrays, the eight generic kinds land in
 * `byKind`, open lookups honour host order, and size/flatten/lookup helpers
 * account for both base and generic contributions.
 */

import type { AnyPluginContribution } from "../../../../src/plugins/sdk";
import {
  GENERIC_CONTRIBUTION_KINDS,
  catalogContributions,
  catalogFromContributions,
  catalogSize,
  defineBoardColumn,
  defineBoardSource,
  defineChatCard,
  defineCommand,
  defineInspectorTab,
  defineSettingsSection,
  defineStatusItem,
  defineToolbarAction,
  findOpenContribution,
  hasContribution,
  isBaseContributionKind,
  openContributionsOfKind,
} from "../../../../src/plugins/sdk";

const baseContributions: AnyPluginContribution[] = [
  { kind: "panel", id: "panel.sidebar", slot: "sidebar", order: 1 },
  { kind: "page", id: "/notes", path: "/notes" },
  { kind: "flow", id: "boot:init", phase: "boot-before", order: 2 },
  { kind: "theme", id: "dark", name: "dark", stylesheets: ["dark.css"] },
  { kind: "locale", id: "en", namespace: "en", files: ["en.json"] },
  {
    kind: "generator",
    id: "gen:docs",
    phase: "before-parse",
    handler: "docs",
  },
];

const genericContributions: AnyPluginContribution[] = [
  defineCommand({ id: "cmd.late", title: "Late", order: 5 }),
  defineCommand({ id: "cmd.early", title: "Early", order: 1 }),
  defineSettingsSection({ id: "settings.general", title: "General" }),
  defineInspectorTab({
    id: "inspector.props",
    title: "Properties",
    component: "PropsTab",
  }),
  defineBoardSource({ id: "board.git", title: "Git", provider: "git" }),
  defineBoardColumn({ id: "col.todo", title: "Todo", sourceId: "board.git" }),
  defineToolbarAction({ id: "toolbar.save", title: "Save" }),
  defineStatusItem({ id: "status.branch", title: "Branch" }),
  defineChatCard({ id: "card.diff", title: "Diff", renderer: "diff" }),
];

const allContributions = [...baseContributions, ...genericContributions];
const catalog = catalogFromContributions(allContributions, 9);

describe("catalogFromContributions with open kinds", () => {
  it("still groups base kinds into their typed arrays", () => {
    expect(catalog.catalogRevision).toBe(9);
    expect(catalog.panels.map((entry) => entry.id)).toEqual(["panel.sidebar"]);
    expect(catalog.pages.map((entry) => entry.id)).toEqual(["/notes"]);
    expect(catalog.flow.map((entry) => entry.id)).toEqual(["boot:init"]);
    expect(catalog.theme.map((entry) => entry.id)).toEqual(["dark"]);
    expect(catalog.locales.map((entry) => entry.id)).toEqual(["en"]);
    expect(catalog.generators.map((entry) => entry.id)).toEqual(["gen:docs"]);
  });

  it("groups each generic kind into byKind keyed by its kind", () => {
    expect(Object.keys(catalog.byKind).sort()).toEqual(
      [...GENERIC_CONTRIBUTION_KINDS].sort()
    );
    expect(catalog.byKind.command.map((entry) => entry.id)).toEqual([
      "cmd.early",
      "cmd.late",
    ]);
    expect(catalog.byKind.settingsSection.map((entry) => entry.id)).toEqual([
      "settings.general",
    ]);
    expect(catalog.byKind.inspectorTab.map((entry) => entry.id)).toEqual([
      "inspector.props",
    ]);
    expect(catalog.byKind.boardSource.map((entry) => entry.id)).toEqual([
      "board.git",
    ]);
    expect(catalog.byKind.boardColumn.map((entry) => entry.id)).toEqual([
      "col.todo",
    ]);
    expect(catalog.byKind.toolbarAction.map((entry) => entry.id)).toEqual([
      "toolbar.save",
    ]);
    expect(catalog.byKind.statusItem.map((entry) => entry.id)).toEqual([
      "status.branch",
    ]);
    expect(catalog.byKind.chatCard.map((entry) => entry.id)).toEqual([
      "card.diff",
    ]);
  });

  it("does not leak base kinds into byKind", () => {
    for (const kind of [
      "panel",
      "page",
      "flow",
      "theme",
      "locale",
      "generator",
    ]) {
      expect(catalog.byKind).not.toHaveProperty(kind);
    }
  });
});

describe("open-kind catalog helpers", () => {
  it("returns generic contributions in host order", () => {
    expect(
      openContributionsOfKind(catalog, "command").map((entry) => entry.id)
    ).toEqual(["cmd.early", "cmd.late"]);
  });

  it("returns an empty list for a kind with no contributions", () => {
    expect(openContributionsOfKind(catalog, "not-registered")).toEqual([]);
  });

  it("resolves base kinds through openContributionsOfKind too", () => {
    expect(
      openContributionsOfKind(catalog, "panel").map((entry) => entry.id)
    ).toEqual(["panel.sidebar"]);
  });

  it("finds open contributions by kind and id", () => {
    expect(
      findOpenContribution(catalog, "chatCard", "card.diff")?.data
    ).toEqual({ title: "Diff", renderer: "diff" });
    expect(
      findOpenContribution(catalog, "chatCard", "card.missing")
    ).toBeUndefined();
    expect(
      findOpenContribution(catalog, "panel", "panel.sidebar")?.id
    ).toBe("panel.sidebar");
  });

  it("reports presence of generic contributions with hasContribution", () => {
    expect(hasContribution(catalog, "toolbarAction", "toolbar.save")).toBe(true);
    expect(hasContribution(catalog, "toolbarAction", "toolbar.missing")).toBe(
      false
    );
    expect(hasContribution(catalog, "not-registered", "anything")).toBe(false);
  });

  it("classifies base versus open kinds", () => {
    for (const kind of GENERIC_CONTRIBUTION_KINDS) {
      expect(isBaseContributionKind(kind)).toBe(false);
    }
    for (const kind of [
      "panel",
      "page",
      "flow",
      "theme",
      "locale",
      "generator",
    ]) {
      expect(isBaseContributionKind(kind)).toBe(true);
    }
  });
});

describe("catalog size and flattening with open kinds", () => {
  it("counts base and generic contributions together", () => {
    expect(catalogSize(catalog)).toBe(allContributions.length);
  });

  it("flattens base and generic contributions together", () => {
    const flat = catalogContributions(catalog);
    const ids = flat.map((entry) => entry.id);

    expect(flat).toHaveLength(allContributions.length);
    for (const contribution of genericContributions) {
      expect(ids).toContain(contribution.id);
    }
    for (const contribution of baseContributions) {
      expect(ids).toContain(contribution.id);
    }
  });

  it("keeps an empty catalog at zero size with an empty byKind", () => {
    const empty = catalogFromContributions([], 0);

    expect(empty.byKind).toEqual({});
    expect(catalogSize(empty)).toBe(0);
  });
});
