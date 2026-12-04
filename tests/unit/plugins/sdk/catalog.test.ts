/**
 * @module integrations/tests/unit/plugins/sdk/catalog.test
 * @summary Unit coverage for the revisioned contribution catalog helpers:
 * grouping, ordering, lookup, size, flattening, and the empty catalog.
 */

import type { PluginContribution } from "@decaf-ts/ui-decorators/plugin";
import {
  catalogContributions,
  catalogFromContributions,
  catalogSize,
  contributionsOfKind,
  emptyCatalog,
  findContribution,
  hasContribution,
} from "../../../../src/plugins/sdk";

const contributions: PluginContribution[] = [
  { kind: "panel", id: "panel-b", slot: "sidebar", order: 2 },
  { kind: "panel", id: "panel-a", slot: "sidebar", order: 1 },
  { kind: "page", id: "/page", path: "/page" },
  { kind: "flow", id: "boot:init", phase: "boot-after" },
  { kind: "theme", id: "dark", name: "dark", stylesheets: ["dark.css"] },
  { kind: "locale", id: "en", namespace: "en", files: ["en.json"] },
];

describe("catalogFromContributions", () => {
  it("groups contributions by kind at the requested revision", () => {
    const catalog = catalogFromContributions(contributions, 7);

    expect(catalog.catalogRevision).toBe(7);
    expect(catalog.panels.map((entry) => entry.id)).toEqual([
      "panel-a",
      "panel-b",
    ]);
    expect(catalog.pages.map((entry) => entry.id)).toEqual(["/page"]);
    expect(catalog.flow.map((entry) => entry.id)).toEqual(["boot:init"]);
    expect(catalog.theme.map((entry) => entry.id)).toEqual(["dark"]);
    expect(catalog.locales.map((entry) => entry.id)).toEqual(["en"]);
  });

  it("defaults the revision to one", () => {
    expect(catalogFromContributions(contributions).catalogRevision).toBe(1);
  });
});

describe("catalog lookups", () => {
  const catalog = catalogFromContributions(contributions);

  it("returns contributions of a kind in host order", () => {
    expect(contributionsOfKind(catalog, "panel").map((entry) => entry.id)).toEqual(
      ["panel-a", "panel-b"]
    );
  });

  it("finds a contribution by kind and id", () => {
    expect(findContribution(catalog, "page", "/page")?.kind).toBe("page");
    expect(findContribution(catalog, "page", "/missing")).toBeUndefined();
  });

  it("reports presence with hasContribution", () => {
    expect(hasContribution(catalog, "theme", "dark")).toBe(true);
    expect(hasContribution(catalog, "theme", "light")).toBe(false);
  });

  it("counts and flattens every contribution", () => {
    expect(catalogSize(catalog)).toBe(contributions.length);
    expect(catalogContributions(catalog)).toHaveLength(contributions.length);
  });
});

describe("emptyCatalog", () => {
  it("creates an empty catalog at a revision", () => {
    const catalog = emptyCatalog(3);

    expect(catalog.catalogRevision).toBe(3);
    expect(catalogSize(catalog)).toBe(0);
  });

  it("defaults the revision to zero", () => {
    expect(emptyCatalog().catalogRevision).toBe(0);
  });
});
