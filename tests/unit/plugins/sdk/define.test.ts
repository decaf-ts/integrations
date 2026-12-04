/**
 * @module integrations/tests/unit/plugins/sdk/define.test
 * @summary Unit coverage for the SDK `definePlugin`/`defineBundle` wrappers:
 * decorator metadata is scanned and stamped with the plugin id, registrations
 * flow through the mock host registry, optional setup runs after contributions,
 * nested bundle plugins register, and disposal unwinds everything.
 */

import {
  PluginError,
  page,
  panel,
  type PluginDefinition,
} from "@decaf-ts/ui-decorators/plugin";
import {
  createMockPluginContext,
  defineBundle,
  definePlugin,
  registerContributions,
  runBundle,
  runPlugin,
} from "../../../../src/plugins/sdk";

@panel({ id: "define-panel", slot: "sidebar", order: 1 })
class DefinePanel {}

@page({ path: "/define-page" })
class DefinePage {}

@panel({ id: "bundle-panel", slot: "footer", order: 2 })
class BundlePanel {}

const manifestObject = {
  name: "@acme/widgets",
  decaf: {
    harness: {
      plugin: {
        apiVersion: 2,
        id: "widgets",
        capabilities: ["panels"],
      },
    },
  },
};

describe("definePlugin", () => {
  it("scans decorated contributions, stamps the plugin id, and registers them", async () => {
    const plugin = definePlugin({
      id: "define",
      contributions: [DefinePanel, DefinePage],
    });

    expect(plugin.id).toBe("define");
    expect(plugin.apiVersion).toBe(2);

    const result = await runPlugin(plugin);
    const { catalog, context } = result;

    expect(catalog.panels.map((entry) => entry.id)).toEqual(["define-panel"]);
    expect(catalog.pages.map((entry) => entry.id)).toEqual(["/define-page"]);
    expect(
      context.registry.contributions.every(
        (entry) => entry.pluginId === "define"
      )
    ).toBe(true);

    result.dispose();
    expect(context.registry.contributions).toHaveLength(0);
  });

  it("derives identity and api version from a parsed manifest object", async () => {
    const plugin = definePlugin({
      manifest: manifestObject,
      contributions: [DefinePanel],
    });

    expect(plugin.id).toBe("widgets");
    expect(plugin.apiVersion).toBe(2);

    const { catalog } = await runPlugin(plugin);
    expect(catalog.panels[0].pluginId).toBe("widgets");
  });

  it("accepts a manifest JSON string", () => {
    const plugin = definePlugin({
      manifest: JSON.stringify(manifestObject),
    });

    expect(plugin.id).toBe("widgets");
  });

  it("lets an explicit id win over the manifest id", () => {
    const plugin = definePlugin({
      id: "explicit",
      manifest: manifestObject,
    });

    expect(plugin.id).toBe("explicit");
  });

  it("runs the optional setup after contributions register", async () => {
    const seen: string[] = [];
    const plugin = definePlugin({
      id: "ordered",
      contributions: [DefinePanel],
      setup(context) {
        seen.push(...context.registry.contributions.map((entry) => entry.id));
        context.registerService?.("ordered-service", { ready: true });
      },
    });

    const result = await runPlugin(plugin);

    expect(seen).toEqual(["define-panel"]);
    expect(result.context.services.has("ordered-service")).toBe(true);
  });

  it("registers a setup disposer so teardown runs it", async () => {
    let disposed = false;
    const plugin = definePlugin({
      id: "disposer",
      contributions: [DefinePanel],
      setup() {
        return () => {
          disposed = true;
        };
      },
    });

    const result = await runPlugin(plugin);
    result.dispose();

    expect(disposed).toBe(true);
  });

  it("rejects options without an id or manifest", () => {
    expect(() => definePlugin({})).toThrow(PluginError);
    expect(() => definePlugin(null as never)).toThrow(PluginError);
  });
});

describe("defineBundle", () => {
  it("registers decorator contributions, nested plugins, and final wiring", async () => {
    const calls: string[] = [];
    let nestedDisposed = false;

    const nested: PluginDefinition = {
      id: "nested",
      setup() {
        calls.push("nested-setup");
        return () => {
          nestedDisposed = true;
        };
      },
    };

    const bundle = defineBundle({
      name: "bundle",
      contributions: [BundlePanel],
      plugins: [nested],
      register() {
        calls.push("bundle-register");
      },
    });

    expect(bundle.name).toBe("bundle");

    const result = await runBundle(bundle);
    const { catalog, context } = result;
    const contribution = catalog.panels[0];

    expect(contribution.id).toBe("bundle-panel");
    expect(contribution.pluginId).toBe("bundle");
    expect(calls).toEqual(["nested-setup", "bundle-register"]);

    result.dispose();
    expect(context.registry.contributions).toHaveLength(0);
    expect(nestedDisposed).toBe(true);
  });

  it("derives the bundle name from a manifest", () => {
    const bundle = defineBundle({ manifest: manifestObject });

    expect(bundle.name).toBe("widgets");
  });

  it("rejects options without a name or manifest", () => {
    expect(() => defineBundle({})).toThrow(PluginError);
    expect(() => defineBundle(null as never)).toThrow(PluginError);
  });
});

describe("registerContributions", () => {
  it("returns an idempotent disposer and records one effect", () => {
    const context = createMockPluginContext();
    const dispose = registerContributions(context, [
      { kind: "panel", id: "manual", slot: "sidebar" },
      { kind: "page", id: "/manual", path: "/manual" },
    ]);

    expect(context.registry.contributions).toHaveLength(2);
    expect(context.effects).toHaveLength(1);

    dispose();
    dispose();

    expect(context.registry.contributions).toHaveLength(0);
  });
});
