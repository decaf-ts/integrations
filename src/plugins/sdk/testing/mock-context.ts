import {
  PLUGIN_API_VERSION,
  type FlowStepContribution,
  type GeneratorContribution,
  type LocaleNamespaceContribution,
  type PageContribution,
  type PanelContribution,
  type PluginBundle,
  type PluginContext,
  type PluginContribution,
  type PluginContributionRegistry,
  type PluginDefinition,
  type PluginDisposable,
  type PluginEventBus,
  type ThemeContribution,
  type PluginSetupResult,
} from "@decaf-ts/ui-decorators/plugin";
import {
  catalogFromContributions,
  type ContributionCatalog,
} from "../shared/catalog";
import { contributionKey, dedupeContributions } from "../shared/contributions";

/**
 * @description In-memory contribution registry for plugin tests.
 * @summary Implements the host registry contract without a real host,
 * recording every registration so tests can assert the catalog and verify that
 * disposers remove entries. Registering the same `kind` and `id` replaces the
 * prior entry, matching the host.
 * @class RecordingContributionRegistry
 * @implements PluginContributionRegistry
 * @memberOf module:integrations.plugins.sdk.testing
 */
export class RecordingContributionRegistry implements PluginContributionRegistry {
  private readonly entries = new Map<string, PluginContribution>();

  /**
   * @description Current registered contributions, de-duplicated by kind/id.
   * @returns {PluginContribution[]} Recorded contributions.
   */
  get contributions(): PluginContribution[] {
    return [...this.entries.values()];
  }

  /**
   * @description Registers any contribution.
   * @param {PluginContribution} contribution Contribution to record.
   * @returns {PluginDisposable} Removes the contribution when called.
   */
  register(contribution: PluginContribution): PluginDisposable {
    const key = contributionKey(contribution);
    this.entries.set(key, contribution);
    return () => {
      if (this.entries.get(key) === contribution) this.entries.delete(key);
    };
  }

  /**
   * @description Registers a panel contribution.
   * @param {PanelContribution} contribution Panel to record.
   * @returns {PluginDisposable} Removes the panel when called.
   */
  registerPanel(contribution: PanelContribution): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Registers a page contribution.
   * @param {PageContribution} contribution Page to record.
   * @returns {PluginDisposable} Removes the page when called.
   */
  registerPage(contribution: PageContribution): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Registers a flow-step contribution.
   * @param {FlowStepContribution} contribution Flow step to record.
   * @returns {PluginDisposable} Removes the flow step when called.
   */
  registerFlowStep(contribution: FlowStepContribution): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Registers a theme contribution.
   * @param {ThemeContribution} contribution Theme to record.
   * @returns {PluginDisposable} Removes the theme when called.
   */
  registerTheme(contribution: ThemeContribution): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Registers a locale namespace contribution.
   * @param {LocaleNamespaceContribution} contribution Locale to record.
   * @returns {PluginDisposable} Removes the locale when called.
   */
  registerLocaleNamespace(
    contribution: LocaleNamespaceContribution
  ): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Registers a build-time generator contribution.
   * @param {GeneratorContribution} contribution Generator to record.
   * @returns {PluginDisposable} Removes the generator when called.
   */
  registerGenerator(contribution: GeneratorContribution): PluginDisposable {
    return this.register(contribution);
  }

  /**
   * @description Builds a catalog from the recorded contributions.
   * @param {number} [catalogRevision=1] Catalog revision.
   * @returns {ContributionCatalog} A grouped catalog.
   */
  catalog(catalogRevision = 1): ContributionCatalog {
    return catalogFromContributions(
      dedupeContributions(this.contributions),
      catalogRevision
    );
  }

  /**
   * @description Removes every recorded contribution.
   * @returns {void}
   */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * @description In-memory event bus for plugin tests.
 * @summary Implements the host bus contract with synchronous delivery and
 * listener accounting so tests can assert subscriptions are disposed.
 * @class InMemoryEventBus
 * @implements PluginEventBus
 * @memberOf module:integrations.plugins.sdk.testing
 */
export class InMemoryEventBus implements PluginEventBus {
  private readonly handlers = new Map<
    string,
    Set<(payload: unknown) => void>
  >();

  /**
   * @description Subscribes to a channel.
   * @template T Payload type.
   * @param {string} channel Channel name.
   * @param {function(T): void} handler Handler invoked per emission.
   * @returns {PluginDisposable} Removes the subscription when called.
   */
  on<T = unknown>(
    channel: string,
    handler: (payload: T) => void
  ): PluginDisposable {
    const subscribers =
      this.handlers.get(channel) ?? new Set<(payload: unknown) => void>();
    subscribers.add(handler as (payload: unknown) => void);
    this.handlers.set(channel, subscribers);
    return () => this.off(channel, handler);
  }

  /**
   * @description Removes a channel handler.
   * @template T Payload type.
   * @param {string} channel Channel name.
   * @param {function(T): void} handler Handler to remove.
   * @returns {void}
   */
  off<T = unknown>(channel: string, handler: (payload: T) => void): void {
    const subscribers = this.handlers.get(channel);
    if (!subscribers) return;
    subscribers.delete(handler as (payload: unknown) => void);
    if (!subscribers.size) this.handlers.delete(channel);
  }

  /**
   * @description Emits a payload to every current subscriber.
   * @template T Payload type.
   * @param {string} channel Channel name.
   * @param {T} payload Payload to deliver.
   * @returns {void}
   */
  emit<T = unknown>(channel: string, payload: T): void {
    for (const handler of [...(this.handlers.get(channel) ?? [])]) {
      handler(payload);
    }
  }

  /**
   * @description Counts live subscribers for a channel.
   * @param {string} channel Channel name.
   * @returns {number} Subscriber count.
   */
  listenerCount(channel: string): number {
    return this.handlers.get(channel)?.size ?? 0;
  }

  /**
   * @description Total live subscribers across every channel.
   * @returns {number} Subscriber count.
   */
  totalListeners(): number {
    let total = 0;
    for (const subscribers of this.handlers.values()) total += subscribers.size;
    return total;
  }
}

/**
 * @description Mock plugin context used by SDK tests and plugin tests.
 * @summary Implements the standalone `PluginContext` contract with a recording
 * registry, an in-memory bus, an effect collector, and a service registry. Call
 * `disposeAll()` to run the collected effects in reverse order, mirroring the
 * host's disable/uninstall unwind.
 * @interface
 * @extends PluginContext
 * @memberOf module:integrations.plugins.sdk.testing
 */
export interface MockPluginContext<
  TContext extends PluginContext = PluginContext
> extends PluginContext {
  /** Extra host-context fields merged into the mock, when provided. */
  readonly host?: Partial<TContext>;
  /** Recording contribution registry. */
  readonly registry: RecordingContributionRegistry;
  /** In-memory event bus. */
  readonly bus: InMemoryEventBus;
  /** Collected cleanup effects, in registration order. */
  readonly effects: PluginDisposable[];
  /** Services registered through `registerService`. */
  readonly services: Map<string, unknown>;
  /** Whether the context has already been disposed. */
  readonly disposed: boolean;
  /**
   * @description Runs every collected effect in reverse order.
   * @returns {void}
   */
  disposeAll(): void;
}

/**
 * @description Options for {@link createMockPluginContext}.
 * @interface
 * @memberOf module:integrations.plugins.sdk.testing
 */
export interface MockPluginContextOptions<
  TContext extends PluginContext = PluginContext
> {
  /** Plugin id reported by the context; defaults to `"test-plugin"`. */
  pluginId?: string;
  /** Plugin API version reported by the context; defaults to the current version. */
  apiVersion?: number;
  /** Extra host-context fields to merge into the mock context. */
  host?: Partial<TContext>;
}

/**
 * @description Creates an isolated mock plugin context.
 * @summary Every call returns a fresh registry, bus, effect list, and service
 * map, so tests never share mutable host state.
 * @param {MockPluginContextOptions} [options] Context identity overrides.
 * @returns {MockPluginContext} A fresh mock context.
 * @function createMockPluginContext
 * @memberOf module:integrations.plugins.sdk.testing
 *
 * @example
 * ```typescript
 * import { createMockPluginContext } from "@decaf-ts/integrations/plugins/sdk/testing";
 *
 * const context = createMockPluginContext({ pluginId: "notes" });
 * ```
 */
export function createMockPluginContext<
  TContext extends PluginContext = PluginContext
>(
  options: MockPluginContextOptions<TContext> = {}
): MockPluginContext<TContext> {
  const effects: PluginDisposable[] = [];
  const services = new Map<string, unknown>();
  let disposed = false;

  const context: MockPluginContext<TContext> = {
    ...(options.host ?? {}),
    ...(options.host ? { host: options.host } : {}),
    pluginId: options.pluginId ?? "test-plugin",
    apiVersion: options.apiVersion ?? PLUGIN_API_VERSION,
    bus: new InMemoryEventBus(),
    registry: new RecordingContributionRegistry(),
    effects,
    services,
    get disposed() {
      return disposed;
    },
    effect(dispose: PluginDisposable) {
      effects.push(dispose);
    },
    registerService<T = unknown>(key: string, service: T): PluginDisposable {
      services.set(key, service);
      return () => {
        if (services.get(key) === service) services.delete(key);
      };
    },
    disposeAll() {
      if (disposed) return;
      disposed = true;
      while (effects.length) {
        const dispose = effects.pop();
        dispose?.();
      }
    },
  } as MockPluginContext<TContext>;

  return context;
}

/**
 * @description Result of running a plugin or bundle in a mock context.
 * @interface
 * @memberOf module:integrations.plugins.sdk.testing
 */
export interface RunResult {
  /** The context the plugin ran against. */
  context: MockPluginContext;
  /** The catalog snapshot taken after setup completed. */
  catalog: ContributionCatalog;
  /** Disposes every collected effect. */
  dispose(): void;
}

async function runWith<TContext extends PluginContext = PluginContext>(
  setup: (context: PluginContext) => PluginSetupResult,
  context: MockPluginContext<TContext>
): Promise<RunResult> {
  const result = await setup(context);
  if (typeof result === "function") context.effect(result);
  return {
    context,
    catalog: context.registry.catalog(1),
    dispose: () => context.disposeAll(),
  };
}

/**
 * @description Runs a plugin definition against a mock context.
 * @summary Invokes `plugin.setup`, records any returned disposer, and returns
 * the resulting catalog. The caller owns disposal via `result.dispose()`.
 * @param {PluginDefinition} plugin Plugin to run.
 * @param {MockPluginContext} [context] Existing context, or a fresh one.
 * @returns {Promise<RunResult>} The context, catalog, and disposer.
 * @function runPlugin
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function runPlugin<TContext extends PluginContext = PluginContext>(
  plugin: PluginDefinition,
  context: MockPluginContext<TContext> = createMockPluginContext<TContext>({
    pluginId: plugin.id,
    ...(typeof plugin.apiVersion === "number"
      ? { apiVersion: plugin.apiVersion }
      : {}),
  })
): Promise<RunResult> {
  return runWith((ctx) => plugin.setup(ctx), context);
}

/**
 * @description Runs a bundle against a mock context.
 * @summary Invokes `bundle.register` and returns the resulting catalog.
 * @param {PluginBundle} bundle Bundle to run.
 * @param {MockPluginContext} [context] Existing context, or a fresh one.
 * @returns {Promise<RunResult>} The context, catalog, and disposer.
 * @function runBundle
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function runBundle<TContext extends PluginContext = PluginContext>(
  bundle: PluginBundle,
  context: MockPluginContext<TContext> = createMockPluginContext<TContext>()
): Promise<RunResult> {
  return runWith(async (ctx) => bundle.register(ctx), context);
}
