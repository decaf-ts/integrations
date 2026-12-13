/**
 * @description Current version of the backend plugin API.
 * @summary Integer version negotiated between the host and a backend plugin.
 * Unlike the front-end constant of the same name, this one is owned by the
 * backend host: only plugins whose `apiVersion` equals this value are
 * accepted by {@link isBackendPluginManifestEntry}.
 *
 * @constant
 * @type {number}
 * @readonly
 * @memberOf module:integrations.plugins
 */
export const BACKEND_PLUGIN_API_VERSION = 2 as const;

/**
 * @description Trust model under which backend plugins execute.
 * @summary Always `"process"`: backend plugin code runs in the same Node.js
 * process as the host, so a plugin is trusted at process level rather than
 * sandboxed. Manifests and descriptors surface this value so hosts can make
 * explicit trust decisions.
 *
 * @constant
 * @type {string}
 * @readonly
 * @memberOf module:integrations.plugins
 */
export const BACKEND_PLUGIN_TRUST_MODEL = "process" as const;

/**
 * @description Capabilities a backend plugin can declare.
 * @summary The accepted values of {@link BackendPluginCapability}. Validated
 * against this list by {@link isBackendPluginManifestEntry}; unknown
 * capabilities make the manifest entry invalid. The set mirrors the front-end
 * plugin capabilities.
 *
 * @constant
 * @type {string[]}
 * @readonly
 * @memberOf module:integrations.plugins
 */
export const BACKEND_PLUGIN_CAPABILITIES = [
  "panels",
  "pages",
  "flow",
  "theme",
  "i18n",
  "llm-provider",
  "tools",
  "models",
  "assets",
  "services",
  "controllers",
  "skills",
  "events",
] as const;

/**
 * @description Capability declared by a backend plugin manifest.
 * @summary Union of the literal values in {@link BACKEND_PLUGIN_CAPABILITIES}.
 *
 * @typedef {string} BackendPluginCapability
 * @memberOf module:integrations.plugins
 */
export type BackendPluginCapability =
  (typeof BACKEND_PLUGIN_CAPABILITIES)[number];

/**
 * @description Lifecycle states a backend plugin can be in.
 * @summary The allowed values of {@link BackendPluginState}, ordered along the
 * plugin lifecycle: discovery, validation, rejection or enablement, activation,
 * upgrade, disable, uninstall, and error. The host reports the current state on
 * each {@link BackendPluginDescriptor}.
 *
 * @constant
 * @type {string[]}
 * @readonly
 * @memberOf module:integrations.plugins
 */
export const BACKEND_PLUGIN_STATES = [
  "discovered",
  "validated",
  "rejected",
  "enabled",
  "active",
  "upgrading",
  "disabled",
  "uninstalled",
  "error",
] as const;

/**
 * @description Lifecycle state of a backend plugin.
 * @summary Union of the literal values in {@link BACKEND_PLUGIN_STATES}.
 *
 * @typedef {string} BackendPluginState
 * @memberOf module:integrations.plugins
 */
export type BackendPluginState = (typeof BACKEND_PLUGIN_STATES)[number];

/**
 * @description Contribution kinds a backend plugin can register.
 * @summary The accepted values of {@link BackendPluginContributionKind}. Used
 * by {@link isBackendPluginContribution} to validate runtime contributions and
 * by {@link BackendPluginContext} to type the registration helpers. The
 * additive client kinds `session-activity` and `message-action` are mirrored
 * here so a backend plugin can declare them without a plugin API version bump;
 * they travel through the open contribution envelope rather than a new root
 * slot.
 *
 * @constant
 * @type {string[]}
 * @readonly
 * @memberOf module:integrations.plugins
 */
export const BACKEND_PLUGIN_CONTRIBUTION_KINDS = [
  "model",
  "controller",
  "skill-provider",
  "tool",
  "panel",
  "page",
  "flow",
  "theme",
  "locale",
  "llm-provider",
  "service",
  "session-activity",
  "message-action",
] as const;

/**
 * @description Kind of a backend plugin contribution.
 * @summary Union of the literal values in
 * {@link BACKEND_PLUGIN_CONTRIBUTION_KINDS}.
 *
 * @typedef {string} BackendPluginContributionKind
 * @memberOf module:integrations.plugins
 */
export type BackendPluginContributionKind =
  (typeof BACKEND_PLUGIN_CONTRIBUTION_KINDS)[number];

/**
 * @description Plugin section of a backend plugin's `package.json`.
 * @summary The inner `decaf.plugin` object holding the negotiated
 * `apiVersion`, the plugin `id`, optional declared `capabilities`, and optional
 * `dependsOn` ranges keyed by plugin id.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginManifestEntry {
  /** Plugin API version; must equal {@link BACKEND_PLUGIN_API_VERSION}. */
  apiVersion: number;
  /** Non-empty plugin identifier. */
  id: string;
  /** Declared capabilities; each must be a known capability. */
  capabilities?: BackendPluginCapability[];
  /** Dependency ranges keyed by plugin id. */
  dependsOn?: Record<string, string>;
}

/**
 * @description Shape of a backend plugin's manifest extension.
 * @summary Combines the package `name` with the `decaf.plugin` entry the
 * host reads to discover and validate the plugin. `decaf.plugin` is the single
 * canonical key; the legacy harness-namespaced key is not supported.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginManifest {
  /** Package name from `package.json`. */
  name: string;
  /** Decaf-specific manifest namespace. */
  decaf: {
    /** Plugin declaration consumed by the host. */
    plugin: BackendPluginManifestEntry;
  };
}

/**
 * @description Runtime description of an installed backend plugin.
 * @summary Resolved metadata the host uses to list and manage plugins: identity
 * and version, declared capabilities and dependencies, the trust model, and the
 * current lifecycle state. Returned by {@link BackendPluginHost} methods.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginDescriptor {
  /** Plugin identifier. */
  id: string;
  /** Display name of the plugin. */
  name: string;
  /** Plugin package version. */
  version: string;
  /** Negotiated plugin API version. */
  apiVersion: number;
  /** Capabilities the plugin exposes. */
  capabilities: BackendPluginCapability[];
  /** Dependency ranges keyed by plugin id. */
  dependsOn: Record<string, string>;
  /** Trust model for the plugin; always `"process"`. */
  trust: typeof BACKEND_PLUGIN_TRUST_MODEL;
  /** Current lifecycle state. */
  state: BackendPluginState;
}

/**
 * @description A single contribution registered by a backend plugin.
 * @summary Common envelope for all backend contribution kinds: a literal
 * `kind`, a stable `id`, the owning `pluginId`, and any kind-specific fields as
 * additional string-keyed properties.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginContribution {
  /** Contribution kind; one of {@link BACKEND_PLUGIN_CONTRIBUTION_KINDS}. */
  kind: BackendPluginContributionKind;
  /** Stable identifier, unique per contribution kind. */
  id: string;
  /** Identifier of the plugin that contributed this entry. */
  pluginId?: string;
  /** Kind-specific contribution payload. */
  [key: string]: unknown;
}

/**
 * @description Function that releases a backend registration.
 * @summary Idempotent teardown callback returned by registration and effect
 * APIs; calling it removes or undoes the associated work.
 *
 * @typedef {function(): void} BackendPluginDisposable
 * @memberOf module:integrations.plugins
 */
export type BackendPluginDisposable = () => void;

/**
 * @description Minimal publish/subscribe bus exposed to backend plugins.
 * @summary Host-provided event bus. Handlers are registered per channel and
 * return a {@link BackendPluginDisposable} for removal; `emit` delivers a
 * payload to all handlers currently subscribed to the channel.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginEventBus {
  /**
   * @description Subscribes to a channel.
   * @template T Payload type delivered to the handler.
   * @param {string} channel Channel name to listen on.
   * @param {function(string, T): void} handler Callback invoked per emission.
   * @returns {BackendPluginDisposable} Callback that removes the subscription.
   */
  on<T = unknown>(
    channel: string,
    handler: (payload: T) => void
  ): BackendPluginDisposable;
  /**
   * @description Removes a previously registered handler.
   * @template T Payload type used when the handler was registered.
   * @param {string} channel Channel the handler was registered on.
   * @param {function(string, T): void} handler Handler to remove.
   * @returns {void}
   */
  off<T = unknown>(channel: string, handler: (payload: T) => void): void;
  /**
   * @description Publishes a payload to a channel.
   * @template T Payload type being emitted.
   * @param {string} channel Channel to emit on.
   * @param {T} payload Payload passed to every subscribed handler.
   * @returns {void}
   */
  emit<T = unknown>(channel: string, payload: T): void;
}

/**
 * @description Runtime context handed to a backend plugin's `register` function.
 * @summary Exposes the plugin identity, negotiated API version, and event bus,
 * plus helpers to register models, controllers, skill providers, tools, UI
 * contributions, LLM providers, and services. Each registration returns a
 * {@link BackendPluginDisposable} that the plugin can also wire through
 * `effect` for teardown.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginContext {
  /** Identifier of the plugin being registered. */
  readonly pluginId: string;
  /** API version negotiated for this plugin. */
  readonly apiVersion: number;
  /** Host event bus for cross-plugin communication. */
  readonly bus: BackendPluginEventBus;
  /**
   * @description Registers a cleanup effect.
   * @param {BackendPluginDisposable} dispose Callback invoked when the plugin unloads.
   * @returns {void}
   */
  effect(dispose: BackendPluginDisposable): void;
  /**
   * @description Registers a persistence model.
   * @param {unknown} model Model class or model metadata to register.
   * @param {Record<string, unknown>} options Optional registration options.
   * @returns {BackendPluginDisposable} Callback that unregisters the model.
   */
  registerModel(model: unknown, options?: Record<string, unknown>): BackendPluginDisposable;
  /**
   * @description Registers a controller.
   * @param {unknown} controller Controller class or instance to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the controller.
   */
  registerController(controller: unknown): BackendPluginDisposable;
  /**
   * @description Registers a skill provider.
   * @param {unknown} provider Skill provider to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the provider.
   */
  registerSkillProvider(provider: unknown): BackendPluginDisposable;
  /**
   * @description Registers a tool.
   * @param {unknown} tool Tool definition to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the tool.
   */
  registerTool(tool: unknown): BackendPluginDisposable;
  /**
   * @description Registers a panel contribution.
   * @param {BackendPluginContribution} contribution Panel to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the panel.
   */
  registerPanel(contribution: BackendPluginContribution): BackendPluginDisposable;
  /**
   * @description Registers a page contribution.
   * @param {BackendPluginContribution} contribution Page to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the page.
   */
  registerPage(contribution: BackendPluginContribution): BackendPluginDisposable;
  /**
   * @description Registers a flow step contribution.
   * @param {BackendPluginContribution} contribution Flow step to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the flow step.
   */
  registerFlowStep(
    contribution: BackendPluginContribution
  ): BackendPluginDisposable;
  /**
   * @description Registers a theme contribution.
   * @param {BackendPluginContribution} contribution Theme to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the theme.
   */
  registerTheme(contribution: BackendPluginContribution): BackendPluginDisposable;
  /**
   * @description Registers a locale namespace contribution.
   * @param {BackendPluginContribution} contribution Locale namespace to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the locale namespace.
   */
  registerLocaleNamespace(
    contribution: BackendPluginContribution
  ): BackendPluginDisposable;
  /**
   * @description Registers an LLM provider.
   * @param {BackendPluginContribution} contribution LLM provider to register.
   * @returns {BackendPluginDisposable} Callback that unregisters the provider.
   */
  registerLlmProvider(
    contribution: BackendPluginContribution
  ): BackendPluginDisposable;
  /**
   * @description Registers a service under a key.
   * @param {string} key Service key.
   * @param {unknown} service Service instance to expose.
   * @returns {BackendPluginDisposable} Callback that unregisters the service.
   */
  registerService(
    key: string,
    service: unknown
  ): BackendPluginDisposable;
}

/**
 * @description Loadable backend plugin.
 * @summary Pairs a resolved {@link BackendPluginDescriptor} with a `register`
 * function that receives a {@link BackendPluginContext}. `register` may be
 * synchronous or asynchronous.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPlugin {
  /** Resolved descriptor describing the plugin. */
  readonly descriptor: BackendPluginDescriptor;
  /**
   * @description Registers the plugin against the host.
   * @param {BackendPluginContext} context Runtime context for this plugin.
   * @returns {void | Promise<void>} Resolves once registration completes.
   */
  register(context: BackendPluginContext): void | Promise<void>;
}

/**
 * @description Groups multiple backend plugins under one installable bundle.
 * @summary A bundle has a non-empty `name` and a `register` function that
 * receives the shared host context. `register` may be synchronous or
 * asynchronous.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginBundle {
  /** Non-empty bundle name. */
  name: string;
  /**
   * @description Registers the bundle's plugins with the host.
   * @param {BackendPluginContext} context Runtime context shared by the bundle.
   * @returns {void | Promise<void>} Resolves once registration completes.
   */
  register(context: BackendPluginContext): void | Promise<void>;
}

/**
 * @description Options for installing a backend plugin.
 * @summary Identifies the source and destination of an installation and how the
 * plugin should be handled afterwards: an optional target `version`, whether to
 * `enable` it immediately, whether to `overwrite` an existing installation, and
 * optional installer `context`.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginInstallOptions {
  /** Path of the plugin source or package to install. */
  targetPath: string;
  /** Version to install; the installer default is used when omitted. */
  version?: string;
  /** Enable the plugin after installation. */
  enable?: boolean;
  /** Overwrite an existing installation in place. */
  overwrite?: boolean;
  /** Extra installer context passed through to the implementation. */
  context?: Record<string, unknown>;
}

/**
 * @description Result of installing a backend plugin.
 * @summary Reports where the plugin was installed, its resolved descriptor, the
 * files written, and whether a build ran (`built`) along with any build output.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginInstallResult {
  /** Identifier of the installed plugin. */
  pluginId: string;
  /** Filesystem path of the installed plugin. */
  pluginPath: string;
  /** Resolved descriptor of the installed plugin. */
  descriptor: BackendPluginDescriptor;
  /** Files written during installation. */
  files: string[];
  /** Whether the installer ran a build step. */
  built: boolean;
  /** Captured build output, when a build ran. */
  buildOutput?: string;
}

/**
 * @description Installs and manages backend plugins on disk.
 * @summary Low-level installer contract: install a plugin, uninstall it by id,
 * and toggle it between enabled and disabled, returning the updated descriptor
 * for state-changing operations.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginInstaller {
  /**
   * @description Installs a plugin from the given options.
   * @param {BackendPluginInstallOptions} options Installation options.
   * @returns {Promise<BackendPluginInstallResult>} The installation result.
   */
  install(options: BackendPluginInstallOptions): Promise<BackendPluginInstallResult>;
  /**
   * @description Uninstalls a plugin.
   * @param {string} pluginId Identifier of the plugin to uninstall.
   * @returns {Promise<void>} Resolves once the plugin is removed.
   */
  uninstall(pluginId: string): Promise<void>;
  /**
   * @description Enables a plugin.
   * @param {string} pluginId Identifier of the plugin to enable.
   * @returns {Promise<BackendPluginDescriptor>} The updated descriptor.
   */
  enable(pluginId: string): Promise<BackendPluginDescriptor>;
  /**
   * @description Disables a plugin.
   * @param {string} pluginId Identifier of the plugin to disable.
   * @returns {Promise<BackendPluginDescriptor>} The updated descriptor.
   */
  disable(pluginId: string): Promise<BackendPluginDescriptor>;
}

/**
 * @description Host-facing API for discovering and managing backend plugins.
 * @summary Extends the installer surface with read operations: list installed
 * plugins and fetch one by id. Implementation is supplied by the host.
 *
 * @interface
 * @memberOf module:integrations.plugins
 */
export interface BackendPluginHost {
  /**
   * @description Lists all known plugins.
   * @returns {BackendPluginDescriptor[]} Descriptors for every known plugin.
   */
  list(): BackendPluginDescriptor[];
  /**
   * @description Looks up a plugin by id.
   * @param {string} pluginId Identifier of the plugin to fetch.
   * @returns {BackendPluginDescriptor | undefined} The descriptor, or `undefined`.
   */
  get(pluginId: string): BackendPluginDescriptor | undefined;
  /**
   * @description Installs a plugin from the given options.
   * @param {BackendPluginInstallOptions} options Installation options.
   * @returns {Promise<BackendPluginInstallResult>} The installation result.
   */
  install(
    options: BackendPluginInstallOptions
  ): Promise<BackendPluginInstallResult>;
  /**
   * @description Uninstalls a plugin.
   * @param {string} pluginId Identifier of the plugin to uninstall.
   * @returns {Promise<void>} Resolves once the plugin is removed.
   */
  uninstall(pluginId: string): Promise<void>;
  /**
   * @description Enables a plugin.
   * @param {string} pluginId Identifier of the plugin to enable.
   * @returns {Promise<BackendPluginDescriptor>} The updated descriptor.
   */
  enable(pluginId: string): Promise<BackendPluginDescriptor>;
  /**
   * @description Disables a plugin.
   * @param {string} pluginId Identifier of the plugin to disable.
   * @returns {Promise<BackendPluginDescriptor>} The updated descriptor.
   */
  disable(pluginId: string): Promise<BackendPluginDescriptor>;
}

const BACKEND_CAPABILITIES = new Set<string>(BACKEND_PLUGIN_CAPABILITIES);
const BACKEND_API_VERSIONS = new Set<number>([BACKEND_PLUGIN_API_VERSION]);

/**
 * @description Type guard for a backend plugin contribution.
 * @summary Returns `true` when the value is a non-array object with a non-empty
 * string `id` and a `kind` present in
 * {@link BACKEND_PLUGIN_CONTRIBUTION_KINDS}. Kind-specific fields are not
 * inspected.
 *
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` if the value is a valid {@link BackendPluginContribution}.
 * @function isBackendPluginContribution
 * @memberOf module:integrations.plugins
 *
 * @example
 * ```typescript
 * import { isBackendPluginContribution } from "@decaf-ts/integrations/plugins";
 *
 * const candidate: unknown = { kind: "tool", id: "search" };
 * if (isBackendPluginContribution(candidate)) {
 *   console.log(candidate.kind); // "tool"
 * }
 * ```
 */
export function isBackendPluginContribution(
  value: unknown
): value is BackendPluginContribution {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const contribution = value as Partial<BackendPluginContribution>;
  return (
    typeof contribution.id === "string" &&
    contribution.id.length > 0 &&
    typeof contribution.kind === "string" &&
    BACKEND_PLUGIN_CONTRIBUTION_KINDS.includes(
      contribution.kind as BackendPluginContributionKind
    )
  );
}

/**
 * @description Type guard for a backend plugin manifest entry.
 * @summary Validates the `decaf.plugin` object: `apiVersion` must be an
 * integer equal to {@link BACKEND_PLUGIN_API_VERSION}, `id` must be a non-empty
 * string, and optional `capabilities` and `dependsOn` must have the expected
 * shape with known capability names and non-empty string ranges. Returns
 * `false` for any invalid shape rather than throwing.
 *
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` if the value is a valid {@link BackendPluginManifestEntry}.
 * @function isBackendPluginManifestEntry
 * @memberOf module:integrations.plugins
 *
 * @example
 * ```typescript
 * import { isBackendPluginManifestEntry } from "@decaf-ts/integrations/plugins";
 *
 * const entry: unknown = {
 *   apiVersion: 2,
 *   id: "demo",
 *   capabilities: ["tools", "models"],
 * };
 *
 * if (isBackendPluginManifestEntry(entry)) {
 *   console.log(entry.capabilities); // ["tools", "models"]
 * }
 * ```
 *
 * @mermaid
 * sequenceDiagram
 *   autonumber
 *   participant Caller
 *   participant Guard as isBackendPluginManifestEntry
 *   Caller->>Guard: isBackendPluginManifestEntry(value)
 *   activate Guard
 *   Guard->>Guard: check object and apiVersion
 *   Guard->>Guard: check id is non-empty string
 *   Guard->>Guard: validate capabilities when present
 *   Guard->>Guard: validate dependsOn when present
 *   Guard-->>Caller: true or false
 *   deactivate Guard
 */
export function isBackendPluginManifestEntry(
  value: unknown
): value is BackendPluginManifestEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<BackendPluginManifestEntry>;
  if (
    typeof entry.apiVersion !== "number" ||
    !Number.isInteger(entry.apiVersion) ||
    !BACKEND_API_VERSIONS.has(entry.apiVersion)
  ) {
    return false;
  }
  if (typeof entry.id !== "string" || !entry.id.trim().length) return false;
  if (typeof entry.capabilities !== "undefined") {
    if (
      !Array.isArray(entry.capabilities) ||
      entry.capabilities.some(
        (capability) =>
          typeof capability !== "string" || !BACKEND_CAPABILITIES.has(capability)
      )
    ) {
      return false;
    }
  }
  if (typeof entry.dependsOn !== "undefined") {
    if (
      !entry.dependsOn ||
      typeof entry.dependsOn !== "object" ||
      Array.isArray(entry.dependsOn)
    ) {
      return false;
    }
    if (
      Object.values(entry.dependsOn).some(
        (range) => typeof range !== "string" || !range.trim().length
      )
    ) {
      return false;
    }
  }
  return true;
}
