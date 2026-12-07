/**
 * @module integrations/tests/unit/plugins/sdk/contributions.test
 * @summary Unit coverage for decorator-metadata collection: scanning classes,
 * instances, and module namespaces, de-duplicating by `kind:id` keeping the
 * last definition, ordering by `order` then `id`, and stamping the owning
 * plugin id only on contributions that do not already carry one.
 */

import type { PluginContribution } from "@decaf-ts/ui-decorators/plugin";
import {
  collectContributions,
  collectContributionsOfKind,
  contributionKey,
  createPanelModel,
  dedupeContributions,
  orderContributions,
  withPluginId,
} from "../../../../src/plugins/sdk";
import { page, panel } from "@decaf-ts/ui-decorators/plugin";

@panel({ id: "notes.sidebar", slot: "sidebar", order: 20, title: "Sidebar" })
class SidebarPanel {}

@panel({ id: "notes.footer", slot: "footer", order: 10, title: "Footer" })
class FooterPanel {}

@page({ path: "/notes", title: "Notes" })
class NotesPage {}

@panel({ id: "notes.duplicate", slot: "first", title: "first" })
class DuplicateFirst {}

@panel({ id: "notes.duplicate", slot: "second", title: "second" })
class DuplicateSecond {}

@panel({
  id: "notes.replacement",
  slot: "sidebar",
  replaces: "host.sidebar",
  scope: { routes: ["/notes"], kinds: ["page"], tags: ["beta"] },
})
class ScopedReplacementPanel {}

describe("collectContributions", () => {
  it("scans a decorated class constructor", () => {
    const contributions = collectContributions(SidebarPanel);

    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({
      kind: "panel",
      id: "notes.sidebar",
      slot: "sidebar",
      order: 20,
    });
  });

  it("scans an instance of a decorated class", () => {
    const contributions = collectContributions(new FooterPanel());

    expect(contributions.map((entry) => entry.id)).toEqual(["notes.footer"]);
  });

  it("scans a module namespace object and flattens exported classes", () => {
    const contributions = collectContributions({
      SidebarPanel,
      FooterPanel,
      NotesPage,
    });

    expect(contributions.map((entry) => contributionKey(entry))).toEqual(
      expect.arrayContaining([
        "panel:notes.sidebar",
        "panel:notes.footer",
        "page:/notes",
      ])
    );
  });

  it("accepts an array of mixed sources and dedupes keeping last", () => {
    const contributions = collectContributions([
      SidebarPanel,
      { NotesPage },
      DuplicateFirst,
      DuplicateSecond,
    ]);

    const duplicate = contributions.filter(
      (entry) => entry.id === "notes.duplicate"
    );
    expect(duplicate).toHaveLength(1);
    expect(duplicate[0]).toMatchObject({ slot: "second", title: "second" });
  });

  it("returns an empty list when no source is provided", () => {
    expect(collectContributions()).toEqual([]);
  });

  it("filters collected contributions by kind", () => {
    const pages = collectContributionsOfKind([SidebarPanel, NotesPage], "page");

    expect(pages.map((entry) => entry.id)).toEqual(["/notes"]);
  });
});

describe("panel replaces and scope", () => {
  it("preserves replaces and scope through decorator collection", () => {
    const [contribution] = collectContributions(ScopedReplacementPanel);

    expect(contribution).toMatchObject({
      kind: "panel",
      id: "notes.replacement",
      slot: "sidebar",
      replaces: "host.sidebar",
      scope: { routes: ["/notes"], kinds: ["page"], tags: ["beta"] },
    });
  });

  it("passes replaces and scope through createPanelModel", () => {
    const scope = {
      routes: ["/notes"],
      kinds: ["page"],
      tags: ["beta"],
    };
    const model = createPanelModel({
      id: "notes.replacement",
      slot: "sidebar",
      replaces: "host.sidebar",
      scope,
    });

    expect(model).toMatchObject({
      kind: "panel",
      id: "notes.replacement",
      slot: "sidebar",
      replaces: "host.sidebar",
      scope: { routes: ["/notes"], kinds: ["page"], tags: ["beta"] },
    });
    expect(model.scope).toEqual(scope);
  });
});

describe("dedupeContributions", () => {
  it("keeps the last contribution for a duplicated kind:id", () => {
    const first: PluginContribution = {
      kind: "panel",
      id: "shared",
      slot: "a",
      title: "first",
    };
    const second: PluginContribution = {
      kind: "panel",
      id: "shared",
      slot: "b",
      title: "second",
    };

    expect(dedupeContributions([first, second])).toEqual([second]);
  });

  it("preserves first-seen order for distinct keys", () => {
    const list: PluginContribution[] = [
      { kind: "panel", id: "z", slot: "s" },
      { kind: "panel", id: "a", slot: "s" },
      { kind: "page", id: "z", path: "/z" },
    ];

    expect(dedupeContributions(list).map(contributionKey)).toEqual([
      "panel:z",
      "panel:a",
      "page:z",
    ]);
  });
});

describe("contributionKey", () => {
  it("combines kind and id", () => {
    expect(contributionKey({ kind: "theme", id: "dark", name: "dark", stylesheets: [] })).toBe(
      "theme:dark"
    );
  });
});

describe("orderContributions", () => {
  it("sorts by order ascending with omitted order last, then by id", () => {
    const ordered = orderContributions([
      { kind: "panel", id: "zeta", slot: "s", order: 5 },
      { kind: "panel", id: "alpha", slot: "s", order: 5 },
      { kind: "panel", id: "unset", slot: "s" },
      { kind: "panel", id: "first", slot: "s", order: 1 },
    ]);

    expect(ordered.map((entry) => entry.id)).toEqual([
      "first",
      "alpha",
      "zeta",
      "unset",
    ]);
  });

  it("does not mutate the input array", () => {
    const input: PluginContribution[] = [
      { kind: "panel", id: "b", slot: "s", order: 2 },
      { kind: "panel", id: "a", slot: "s", order: 1 },
    ];

    orderContributions(input);
    expect(input.map((entry) => entry.id)).toEqual(["b", "a"]);
  });
});

describe("withPluginId", () => {
  it("stamps only contributions that do not already have an id", () => {
    const existing: PluginContribution = {
      kind: "panel",
      id: "owned",
      slot: "s",
      pluginId: "original",
    };
    const missing: PluginContribution = {
      kind: "page",
      id: "/orphan",
      path: "/orphan",
    };

    const result = withPluginId([existing, missing], "notes");

    expect(result[0]).toBe(existing);
    expect(result[0].pluginId).toBe("original");
    expect(result[1]).toEqual({ ...missing, pluginId: "notes" });
  });
});
