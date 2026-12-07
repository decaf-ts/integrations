/**
 * @module integrations/tests/unit/plugins/sdk/exports.test
 * @summary Runtime export-surface coverage for
 * `@decaf-ts/integrations/plugins/sdk`: every documented helper is reachable
 * from the single SDK entrypoint, and the contribution factory aliases still
 * produce the expected contribution shapes.
 */

import * as sdk from "../../../../src/plugins/sdk";
import type {
  GeneratorModel,
  PanelContribution,
  PanelScope,
} from "../../../../src/plugins/sdk";

describe("plugins/sdk public exports", () => {
  it("exposes the definition and registration helpers", () => {
    expect(typeof sdk.definePlugin).toBe("function");
    expect(typeof sdk.defineBundle).toBe("function");
    expect(typeof sdk.registerContributions).toBe("function");
  });

  it("exposes the contribution collection and ordering helpers", () => {
    expect(typeof sdk.collectContributions).toBe("function");
    expect(typeof sdk.collectContributionsOfKind).toBe("function");
    expect(typeof sdk.dedupeContributions).toBe("function");
    expect(typeof sdk.contributionKey).toBe("function");
    expect(typeof sdk.orderContributions).toBe("function");
    expect(typeof sdk.withPluginId).toBe("function");
  });

  it("exposes the contribution model factories", () => {
    expect(typeof sdk.createPanelModel).toBe("function");
    expect(typeof sdk.createPageModel).toBe("function");
    expect(typeof sdk.createFlowModel).toBe("function");
    expect(typeof sdk.createLocaleModel).toBe("function");
    expect(typeof sdk.createGeneratorModel).toBe("function");
  });

  it("exposes the catalog helpers", () => {
    expect(typeof sdk.emptyCatalog).toBe("function");
    expect(typeof sdk.catalogFromContributions).toBe("function");
    expect(typeof sdk.contributionsOfKind).toBe("function");
    expect(typeof sdk.findContribution).toBe("function");
    expect(typeof sdk.hasContribution).toBe("function");
    expect(typeof sdk.catalogSize).toBe("function");
    expect(typeof sdk.catalogContributions).toBe("function");
  });

  it("exposes the in-memory testing utilities", () => {
    expect(typeof sdk.createMockPluginContext).toBe("function");
    expect(typeof sdk.runPlugin).toBe("function");
    expect(typeof sdk.runBundle).toBe("function");
    expect(typeof sdk.RecordingContributionRegistry).toBe("function");
    expect(typeof sdk.InMemoryEventBus).toBe("function");
    expect(typeof sdk.assertContribution).toBe("function");
    expect(typeof sdk.assertNoContribution).toBe("function");
    expect(typeof sdk.assertCatalogContains).toBe("function");
    expect(typeof sdk.assertContributionOrder).toBe("function");
    expect(typeof sdk.requireContribution).toBe("function");
  });

  it("no longer exposes the bundled skill provider (relocated to @decaf-ts/harness-plugin-sdk)", () => {
    const surface = sdk as Record<string, unknown>;
    expect("BundledSkillProvider" in surface).toBe(false);
    expect("createBundledSkillProvider" in surface).toBe(false);
    expect("BUNDLED_SKILL_NAME_PATTERN" in surface).toBe(false);
  });

  it("re-exports the standalone plugin decorators", () => {
    expect(typeof sdk.panel).toBe("function");
    expect(typeof sdk.page).toBe("function");
    expect(typeof sdk.flow).toBe("function");
    expect(typeof sdk.theme).toBe("function");
    expect(typeof sdk.locale).toBe("function");
    expect(typeof sdk.generator).toBe("function");
    expect(typeof sdk.parsePluginManifest).toBe("function");
    expect(typeof sdk.collectPluginContributions).toBe("function");
  });

  it("re-exports the generator phases and panel targeting constants", () => {
    expect([...sdk.GENERATOR_PHASES]).toEqual([
      "before-parse",
      "new-doclet",
      "after-parse",
    ]);
  });

  it("exposes GeneratorModel, PanelScope, and replaces through the SDK surface", () => {
    const generatorModel: GeneratorModel = sdk.createGeneratorModel({
      phase: "before-parse",
    });
    const scope: PanelScope = { routes: ["/notes"] };
    const panelModel: PanelContribution = sdk.createPanelModel({
      id: "notes.panel",
      slot: "sidebar",
      replaces: "host.sidebar",
      scope,
    });

    expect(generatorModel.kind).toBe("generator");
    expect(panelModel.replaces).toBe("host.sidebar");
    expect(panelModel.scope).toBe(scope);
  });

  it("keeps the @theme decorator exported and producing a theme contribution", () => {
    @sdk.theme({ name: "midnight", stylesheets: ["/themes/midnight.css"] })
    class MidnightTheme {}

    const contributions = sdk.collectContributions(MidnightTheme);

    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({
      kind: "theme",
      id: "midnight",
      name: "midnight",
      stylesheets: ["/themes/midnight.css"],
    });
  });
});
