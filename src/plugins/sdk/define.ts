import {
  defineBundle as defineBundleBase,
  definePlugin as definePluginBase,
  parsePluginManifest,
  PluginError,
  type PluginBundle,
  type PluginContext,
  type PluginContribution,
  type PluginDefinition,
  type PluginDisposable,
  type PluginSetupResult,
} from "@decaf-ts/ui-decorators/plugin";
import {
  collectContributions,
  withPluginId,
  type ContributionSource,
} from "./shared/contributions";

/**
 * @description Registers decorator-authored contributions on a plugin context.
 * @summary Registers every contribution through the host registry and records
 * a single reverse-order disposer through `context.effect`, so disabling the
 * plugin unwinds all of them. Returns the same disposer for callers that need
 * to release early; calling it twice is safe.
 * @param {PluginContext} context Host plugin context.
 * @param {PluginContribution[]} contributions Contributions to register.
 * @returns {PluginDisposable} Reverse-order disposer for the registrations.
 * @function registerContributions
 * @memberOf module:integrations.plugins.sdk
 */
export function registerContributions(
  context: PluginContext,
  contributions: PluginContribution[]
): PluginDisposable {
  const disposers = contributions.map((contribution) =>
    context.registry.register(contribution)
  );
  let active = true;
  const dispose = () => {
    if (!active) return;
    active = false;
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      disposers[index]();
    }
  };
  context.effect(dispose);
  return dispose;
}

function applySetupResult(
  context: PluginContext,
  result: PluginSetupResult
): void | Promise<void> {
  if (result && typeof (result as Promise<unknown>).then === "function") {
    return (result as Promise<void | PluginDisposable>).then((resolved) => {
      if (typeof resolved === "function") context.effect(resolved);
    });
  }
  if (typeof result === "function") context.effect(result);
}

/**
 * @description Options accepted by the SDK `definePlugin` wrapper.
 * @summary Either `id` or a `manifest` must provide the plugin identity. The
 * wrapper scans `contributions` for decorator metadata and registers those
 * contributions before running the optional imperative `setup`. The decorator
 * metadata remains the authoritative definition path; `setup` is optional
 * wiring only.
 * @interface
 * @memberOf module:integrations.plugins.sdk
 */
export interface DefinePluginOptions {
  /** Plugin id; defaults to the manifest id. */
  id?: string;
  /** Plugin API version; defaults to the manifest version, then the current version. */
  apiVersion?: number;
  /** Optional `package.json` manifest (object or JSON string) to read the id/version from. */
  manifest?: unknown;
  /** Decorated classes, instances, or module namespaces to scan. */
  contributions?: ContributionSource | ContributionSource[];
  /** Optional imperative setup run after decorator contributions register. */
  setup?: (context: PluginContext) => PluginSetupResult;
}

/**
 * @description Defines a plugin from decorator metadata plus optional wiring.
 * @summary A thin convenience over `definePlugin` from
 * `@decaf-ts/ui-decorators/plugin`: it resolves id/version from an optional
 * manifest, scans the decorated contribution sources, registers each one
 * through the host registry, and then runs the optional imperative setup. It
 * does not introduce a second registration path; every contribution originates
 * from decorator metadata.
 * @param {DefinePluginOptions} options Plugin definition options.
 * @returns {PluginDefinition} A validated standalone plugin definition.
 * @throws {PluginError} When neither an id nor a manifest id is available.
 * @function definePlugin
 * @memberOf module:integrations.plugins.sdk
 *
 * @example
 * ```typescript
 * import { definePlugin } from "@decaf-ts/integrations/plugins/sdk";
 * import { NotesPanelModel } from "./shared/notes-panel.model";
 *
 * export const notesPlugin = definePlugin({
 *   id: "notes",
 *   contributions: [NotesPanelModel],
 * });
 * ```
 */
export function definePlugin(options: DefinePluginOptions): PluginDefinition {
  if (!options || typeof options !== "object") {
    throw new PluginError("definePlugin requires an options object");
  }
  const manifest = options.manifest
    ? parsePluginManifest(options.manifest)
    : undefined;
  const id = options.id ?? manifest?.id;
  if (!id) {
    throw new PluginError(
      'definePlugin requires an "id" or a manifest with decaf.harness.plugin.id'
    );
  }
  const apiVersion = options.apiVersion ?? manifest?.apiVersion;
  const contributions = withPluginId(collectContributions(options.contributions), id);

  return definePluginBase({
    id,
    ...(typeof apiVersion === "number" ? { apiVersion } : {}),
    setup(context) {
      registerContributions(context, contributions);
      return applySetupResult(context, options.setup?.(context));
    },
  });
}

/**
 * @description Options accepted by the SDK `defineBundle` wrapper.
 * @summary A bundle groups decorator-authored contributions and optional nested
 * plugins under one name. The bundle name defaults to the manifest id. The
 * optional imperative `register` runs last, after every decorator-derived
 * contribution and nested plugin has registered.
 * @interface
 * @memberOf module:integrations.plugins.sdk
 */
export interface DefineBundleOptions {
  /** Bundle name; defaults to the manifest id. */
  name?: string;
  /** Optional `package.json` manifest (object or JSON string) used for identity. */
  manifest?: unknown;
  /** Decorated classes, instances, or module namespaces to scan. */
  contributions?: ContributionSource | ContributionSource[];
  /** Nested plugin definitions registered through the shared context. */
  plugins?: PluginDefinition[];
  /** Optional imperative registration run after the derived registrations. */
  register?: (context: PluginContext) => void | Promise<void>;
}

/**
 * @description Defines an installable bundle from decorator metadata.
 * @summary Scans the decorated contribution sources, registers them, runs each
 * nested plugin's `setup`, and finally runs the optional imperative `register`.
 * All registrations go through `context.effect`, so the host's reverse unwind
 * removes them on disable or uninstall. `defineBundle` is a thin convenience:
 * it derives everything it can from decorator metadata and never competes with
 * the decorators as a definition path.
 * @param {DefineBundleOptions} options Bundle definition options.
 * @returns {PluginBundle} A validated standalone bundle.
 * @throws {PluginError} When neither a name nor a manifest id is available.
 * @function defineBundle
 * @memberOf module:integrations.plugins.sdk
 *
 * @example
 * ```typescript
 * import { defineBundle } from "@decaf-ts/integrations/plugins/sdk";
 * import { NotesPanelModel, NotesPageModel } from "./shared/index";
 *
 * export const notesBundle = defineBundle({
 *   name: "notes",
 *   contributions: [NotesPanelModel, NotesPageModel],
 * });
 * ```
 */
export function defineBundle(options: DefineBundleOptions): PluginBundle {
  if (!options || typeof options !== "object") {
    throw new PluginError("defineBundle requires an options object");
  }
  const manifest = options.manifest
    ? parsePluginManifest(options.manifest)
    : undefined;
  const name = options.name ?? manifest?.id;
  if (!name) {
    throw new PluginError(
      'defineBundle requires a "name" or a manifest with decaf.harness.plugin.id'
    );
  }
  const pluginId = manifest?.id ?? name;
  const contributions = withPluginId(
    collectContributions(options.contributions),
    pluginId
  );

  return defineBundleBase({
    name,
    async register(context) {
      registerContributions(context, contributions);
      for (const plugin of options.plugins ?? []) {
        const result = await plugin.setup(context);
        if (typeof result === "function") context.effect(result);
      }
      await options.register?.(context);
    },
  });
}
