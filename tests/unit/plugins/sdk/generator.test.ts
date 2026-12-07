/**
 * @module integrations/tests/unit/plugins/sdk/generator.test
 * @summary Unit coverage for build-time generator contributions: `@generator`
 * metadata is collected like any other kind, narrowed by
 * `collectContributionsOfKind`, grouped into `catalogFromContributions().generators`,
 * ordered by `orderContributions`, and built with `createGeneratorModel`'s
 * `${phase}:${handler}` id default.
 */

import {
  GENERATOR_PHASES,
  generator,
} from "@decaf-ts/ui-decorators/plugin";
import {
  catalogFromContributions,
  collectContributions,
  collectContributionsOfKind,
  createGeneratorModel,
  orderContributions,
} from "../../../../src/plugins/sdk";

@generator({ phase: "before-parse", order: 20 })
class BeforeParse {}

@generator({ phase: "after-parse", order: 10 })
class AfterParse {}

@generator({ phase: "new-doclet", handler: "AddStories" })
class CustomHandler {}

describe("generator contribution collection", () => {
  it("collects @generator classes with collectContributions", () => {
    const contributions = collectContributions([BeforeParse, AfterParse]);

    expect(contributions).toHaveLength(2);
    expect(contributions.map((entry) => entry.kind)).toEqual([
      "generator",
      "generator",
    ]);
    expect(contributions.map((entry) => entry.id)).toEqual([
      "before-parse:BeforeParse",
      "after-parse:AfterParse",
    ]);
  });

  it("filters generators with collectContributionsOfKind", () => {
    const generators = collectContributionsOfKind(
      [BeforeParse, AfterParse, CustomHandler],
      "generator"
    );

    expect(generators).toHaveLength(3);
    expect(generators.every((entry) => entry.kind === "generator")).toBe(true);
    expect(generators.map((entry) => entry.handler)).toEqual([
      "BeforeParse",
      "AfterParse",
      "AddStories",
    ]);
  });

  it("groups generators into catalogFromContributions().generators", () => {
    const catalog = catalogFromContributions(
      collectContributions([BeforeParse, AfterParse])
    );

    expect(catalog.generators.map((entry) => entry.id)).toEqual([
      "after-parse:AfterParse",
      "before-parse:BeforeParse",
    ]);
  });

  it("orders generators by order then id with orderContributions", () => {
    const ordered = orderContributions(
      collectContributions([BeforeParse, AfterParse])
    );

    expect(ordered.map((entry) => entry.id)).toEqual([
      "after-parse:AfterParse",
      "before-parse:BeforeParse",
    ]);
  });

  it("keeps the generator phase literals exposed by GENERATOR_PHASES", () => {
    expect([...GENERATOR_PHASES]).toEqual([
      "before-parse",
      "new-doclet",
      "after-parse",
    ]);
  });
});

describe("createGeneratorModel", () => {
  it("defaults handler to generator and id to phase:handler", () => {
    const model = createGeneratorModel({ phase: "new-doclet" });

    expect(model).toMatchObject({
      kind: "generator",
      phase: "new-doclet",
      handler: "generator",
      id: "new-doclet:generator",
    });
  });

  it("honors an explicit handler and derives the default id from it", () => {
    const model = createGeneratorModel({
      phase: "after-parse",
      handler: "AddStories",
    });

    expect(model).toMatchObject({
      kind: "generator",
      phase: "after-parse",
      handler: "AddStories",
      id: "after-parse:AddStories",
    });
  });

  it("keeps an explicit id", () => {
    const model = createGeneratorModel({
      phase: "before-parse",
      handler: "AddStories",
      id: "custom",
    });

    expect(model.id).toBe("custom");
    expect(model.handler).toBe("AddStories");
  });
});
