/**
 * @module integrations/tests/unit/plugins/sdk/testing.test
 * @summary Unit coverage for the in-memory plugin test utilities: fresh mock
 * contexts, the recording registry, the in-memory event bus, the catalog
 * assertions, and the run/disable helpers.
 */

import { PluginError } from "@decaf-ts/ui-decorators/plugin";
import {
  InMemoryEventBus,
  RecordingContributionRegistry,
  assertCatalogContains,
  assertContribution,
  assertContributionOrder,
  assertNoContribution,
  catalogFromContributions,
  createMockPluginContext,
  defineBundle,
  requireContribution,
  runBundle,
} from "../../../../src/plugins/sdk";

describe("createMockPluginContext", () => {
  it("creates isolated contexts with defaults", () => {
    const first = createMockPluginContext();
    const second = createMockPluginContext();

    expect(first.pluginId).toBe("test-plugin");
    expect(first.apiVersion).toBe(2);
    expect(first.registry).not.toBe(second.registry);
    expect(first.bus).not.toBe(second.bus);
    expect(first.disposed).toBe(false);

    first.registry.register({ kind: "panel", id: "p", slot: "s" });
    expect(second.registry.contributions).toHaveLength(0);
  });

  it("honors identity overrides and host fields", () => {
    const context = createMockPluginContext({
      pluginId: "notes",
      apiVersion: 2,
      host: { extra: true } as never,
    });

    expect(context.pluginId).toBe("notes");
    expect((context as unknown as { extra?: boolean }).extra).toBe(true);
  });

  it("disposes collected effects in reverse order once", () => {
    const context = createMockPluginContext();
    const order: number[] = [];

    context.effect(() => order.push(1));
    context.effect(() => order.push(2));

    context.disposeAll();
    context.disposeAll();

    expect(order).toEqual([2, 1]);
    expect(context.disposed).toBe(true);
  });
});

describe("RecordingContributionRegistry", () => {
  it("replaces an entry with the same kind:id and removes it via its disposer", () => {
    const registry = new RecordingContributionRegistry();
    const first = registry.register({ kind: "panel", id: "p", slot: "a" });
    registry.register({ kind: "panel", id: "p", slot: "b" });

    expect(registry.contributions).toHaveLength(1);
    expect((registry.contributions[0] as { slot: string }).slot).toBe("b");

    first();
    expect(registry.contributions).toHaveLength(1);

    registry.clear();
    expect(registry.contributions).toHaveLength(0);
  });

  it("builds a catalog from its recorded contributions", () => {
    const registry = new RecordingContributionRegistry();
    registry.registerPanel({ kind: "panel", id: "p", slot: "s" });
    registry.registerPage({ kind: "page", id: "/p", path: "/p" });

    const catalog = registry.catalog(4);

    expect(catalog.catalogRevision).toBe(4);
    expect(catalog.panels).toHaveLength(1);
    expect(catalog.pages).toHaveLength(1);
  });
});

describe("InMemoryEventBus", () => {
  it("delivers events and tracks listener counts", () => {
    const bus = new InMemoryEventBus();
    const received: string[] = [];
    const dispose = bus.on<string>("topic", (payload) => received.push(payload));

    expect(bus.listenerCount("topic")).toBe(1);
    expect(bus.totalListeners()).toBe(1);

    bus.emit("topic", "hello");
    expect(received).toEqual(["hello"]);

    dispose();
    expect(bus.listenerCount("topic")).toBe(0);
    expect(bus.totalListeners()).toBe(0);
  });
});

describe("catalog assertions", () => {
  const catalog = catalogFromContributions([
    { kind: "panel", id: "sidebar", slot: "sidebar", order: 1 },
    { kind: "panel", id: "footer", slot: "footer", order: 2 },
    { kind: "page", id: "/notes", path: "/notes" },
  ]);

  it("accepts present contributions and rejects absent ones", () => {
    expect(() =>
      assertContribution(catalog, { kind: "panel", id: "sidebar" })
    ).not.toThrow();
    expect(() =>
      assertContribution(catalog, { kind: "panel", id: "missing" })
    ).toThrow(PluginError);
    expect(() =>
      assertNoContribution(catalog, { kind: "theme", id: "dark" })
    ).not.toThrow();
    expect(() =>
      assertNoContribution(catalog, { kind: "page", id: "/notes" })
    ).toThrow(PluginError);
  });

  it("checks a list of expected contributions", () => {
    expect(() =>
      assertCatalogContains(catalog, [
        { kind: "panel", id: "sidebar" },
        { kind: "page", id: "/notes" },
      ])
    ).not.toThrow();
  });

  it("checks ordered ids per kind", () => {
    expect(() =>
      assertContributionOrder(catalog, "panel", ["sidebar", "footer"])
    ).not.toThrow();
    expect(() =>
      assertContributionOrder(catalog, "panel", ["footer", "sidebar"])
    ).toThrow(PluginError);
  });

  it("returns a contribution or throws when missing", () => {
    expect(requireContribution(catalog, "page", "/notes").path).toBe("/notes");
    expect(() => requireContribution(catalog, "page", "/missing")).toThrow(
      PluginError
    );
  });
});

describe("runBundle", () => {
  it("returns the catalog and disposes registrations", async () => {
    const bundle = defineBundle({
      name: "testing-bundle",
      register(context) {
        context.effect(
          context.registry.register({
            kind: "panel",
            id: "manual",
            slot: "sidebar",
          })
        );
      },
    });

    const result = await runBundle(bundle);
    expect(result.catalog.panels[0].id).toBe("manual");

    result.dispose();
    expect(result.context.registry.contributions).toHaveLength(0);
  });
});
