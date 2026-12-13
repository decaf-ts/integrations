import {
  createContributionKindRegistry,
  type Contribution,
  type ContributionKindDefinition,
  type ContributionKindRegistry,
} from "@decaf-ts/ui-decorators/plugin";

/**
 * @description Contribution kinds shipped by the generic SDK kind set.
 * @summary These eight kinds cover common harness surfaces without forcing the
 * host to model each one as a base kind. Downstream packages use the same open
 * envelope for their own kinds.
 * @const GENERIC_CONTRIBUTION_KINDS
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export const GENERIC_CONTRIBUTION_KINDS = [
  "command",
  "settingsSection",
  "inspectorTab",
  "boardSource",
  "boardColumn",
  "toolbarAction",
  "statusItem",
  "chatCard",
] as const;

/**
 * @description Union of the generic contribution kind discriminators.
 * @typedef {('command'|'settingsSection'|'inspectorTab'|'boardSource'|'boardColumn'|'toolbarAction'|'statusItem'|'chatCard')} GenericContributionKind
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type GenericContributionKind =
  (typeof GENERIC_CONTRIBUTION_KINDS)[number];

/**
 * @description Identity fields shared by every generic contribution envelope.
 * @interface ContributionIdentity
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface ContributionIdentity {
  /** Stable identifier, unique per kind within a plugin. */
  id: string;
  /** Owning plugin id, when already known. */
  pluginId?: string;
  /** Optional ordering hint; lower values are applied earlier. */
  order?: number;
  /** Human-readable title shown to users. */
  title?: string;
  /** Short label used in the generated plugin README. */
  label?: string;
  /** What the contribution does once the owning plugin is enabled. */
  description?: string;
  /** How to reach the contribution (route, slot, command id, ...). */
  location?: string;
}

/**
 * @description Payload of a `command` contribution (command palette entry).
 * @interface CommandData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface CommandData {
  /** Human-readable command label. */
  title: string;
  /** Optional grouping category. */
  category?: string;
  /** Optional icon identifier. */
  icon?: string;
  /** Optional keyboard shortcut hint. */
  shortcut?: string;
  /** Optional command handler identifier resolved by the host. */
  handler?: string;
}

/**
 * @description Payload of a `settingsSection` contribution.
 * @interface SettingsSectionData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface SettingsSectionData {
  /** Section title. */
  title: string;
  /** Optional component identifier used to render the section. */
  component?: string;
  /** Optional ordering hint within the settings surface. */
  order?: number;
}

/**
 * @description Payload of an `inspectorTab` contribution.
 * @interface InspectorTabData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface InspectorTabData {
  /** Tab title. */
  title: string;
  /** Component identifier used to render the tab. */
  component: string;
  /** Optional selection scopes the tab applies to. */
  scope?: string[];
}

/**
 * @description Payload of a `boardSource` contribution.
 * @interface BoardSourceData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface BoardSourceData {
  /** Source title. */
  title: string;
  /** Provider identifier that supplies board data. */
  provider: string;
}

/**
 * @description Payload of a `boardColumn` contribution.
 * @interface BoardColumnData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface BoardColumnData {
  /** Column title. */
  title: string;
  /** Optional id of the board source the column reads from. */
  sourceId?: string;
}

/**
 * @description Payload of a `toolbarAction` contribution.
 * @interface ToolbarActionData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface ToolbarActionData {
  /** Action label. */
  title: string;
  /** Optional icon identifier. */
  icon?: string;
  /** Optional command id invoked by the action. */
  commandId?: string;
}

/**
 * @description Severity levels available to `statusItem` contributions.
 * @typedef {('info'|'success'|'warning'|'error')} StatusSeverity
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type StatusSeverity = "info" | "success" | "warning" | "error";

/**
 * @description Payload of a `statusItem` contribution.
 * @interface StatusItemData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface StatusItemData {
  /** Status text. */
  title: string;
  /** Optional severity controlling the status styling. */
  severity?: StatusSeverity;
}

/**
 * @description Payload of a `chatCard` contribution.
 * @interface ChatCardData
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export interface ChatCardData {
  /** Card title. */
  title: string;
  /** Renderer identifier used to draw the card. */
  renderer: string;
  /** Optional plain-text fallback shown when the renderer is unavailable. */
  fallbackText?: string;
}

/**
 * @description A `command` contribution envelope.
 * @typedef {Contribution<'command', CommandData>} CommandContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type CommandContribution = Contribution<"command", CommandData>;
/**
 * @description A `settingsSection` contribution envelope.
 * @typedef {Contribution<'settingsSection', SettingsSectionData>} SettingsSectionContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type SettingsSectionContribution = Contribution<
  "settingsSection",
  SettingsSectionData
>;
/**
 * @description An `inspectorTab` contribution envelope.
 * @typedef {Contribution<'inspectorTab', InspectorTabData>} InspectorTabContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type InspectorTabContribution = Contribution<
  "inspectorTab",
  InspectorTabData
>;
/**
 * @description A `boardSource` contribution envelope.
 * @typedef {Contribution<'boardSource', BoardSourceData>} BoardSourceContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type BoardSourceContribution = Contribution<"boardSource", BoardSourceData>;
/**
 * @description A `boardColumn` contribution envelope.
 * @typedef {Contribution<'boardColumn', BoardColumnData>} BoardColumnContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type BoardColumnContribution = Contribution<"boardColumn", BoardColumnData>;
/**
 * @description A `toolbarAction` contribution envelope.
 * @typedef {Contribution<'toolbarAction', ToolbarActionData>} ToolbarActionContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type ToolbarActionContribution = Contribution<
  "toolbarAction",
  ToolbarActionData
>;
/**
 * @description A `statusItem` contribution envelope.
 * @typedef {Contribution<'statusItem', StatusItemData>} StatusItemContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type StatusItemContribution = Contribution<"statusItem", StatusItemData>;
/**
 * @description A `chatCard` contribution envelope.
 * @typedef {Contribution<'chatCard', ChatCardData>} ChatCardContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type ChatCardContribution = Contribution<"chatCard", ChatCardData>;

/**
 * @description Union of every generic contribution envelope.
 * @typedef {CommandContribution|SettingsSectionContribution|InspectorTabContribution|BoardSourceContribution|BoardColumnContribution|ToolbarActionContribution|StatusItemContribution|ChatCardContribution} GenericContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export type GenericContribution =
  | CommandContribution
  | SettingsSectionContribution
  | InspectorTabContribution
  | BoardSourceContribution
  | BoardColumnContribution
  | ToolbarActionContribution
  | StatusItemContribution
  | ChatCardContribution;

/**
 * @description Builds a generic contribution envelope from factory options.
 * @summary Splits the shared identity fields (`id`, `pluginId`, `order`) from
 * the kind-specific payload and rejects an empty id.
 * @template K Contribution kind.
 * @template P Kind-specific payload.
 * @param {K} kind Contribution kind discriminator.
 * @param {ContributionIdentity & P} options Identity plus payload fields.
 * @returns {Contribution<K, P>} A well-formed contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function envelope
 * @memberOf module:integrations.plugins.sdk.kinds
 */
function envelope<K extends string, P>(
  kind: K,
  options: ContributionIdentity & P
): Contribution<K, P> {
  const { id, pluginId, order, ...data } = options as ContributionIdentity &
    P & { id: string };
  if (typeof id !== "string" || !id.trim().length) {
    throw new Error(`Contribution "${kind}" requires a non-empty id`);
  }
  const { title, label, description, location } =
    options as ContributionIdentity;
  return {
    kind,
    id,
    ...(pluginId ? { pluginId } : {}),
    ...(typeof order === "number" ? { order } : {}),
    ...(title ? { title } : {}),
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    data: data as P,
  };
}

/**
 * @description Defines a `command` contribution.
 * @param {ContributionIdentity & CommandData} options Identity plus payload fields.
 * @returns {CommandContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineCommand
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineCommand(
  options: ContributionIdentity & CommandData
): CommandContribution {
  return envelope("command", options);
}

/**
 * @description Defines a `settingsSection` contribution.
 * @param {ContributionIdentity & SettingsSectionData} options Identity plus payload fields.
 * @returns {SettingsSectionContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineSettingsSection
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineSettingsSection(
  options: ContributionIdentity & SettingsSectionData
): SettingsSectionContribution {
  return envelope("settingsSection", options);
}

/**
 * @description Defines an `inspectorTab` contribution.
 * @param {ContributionIdentity & InspectorTabData} options Identity plus payload fields.
 * @returns {InspectorTabContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineInspectorTab
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineInspectorTab(
  options: ContributionIdentity & InspectorTabData
): InspectorTabContribution {
  return envelope("inspectorTab", options);
}

/**
 * @description Defines a `boardSource` contribution.
 * @param {ContributionIdentity & BoardSourceData} options Identity plus payload fields.
 * @returns {BoardSourceContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineBoardSource
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineBoardSource(
  options: ContributionIdentity & BoardSourceData
): BoardSourceContribution {
  return envelope("boardSource", options);
}

/**
 * @description Defines a `boardColumn` contribution.
 * @param {ContributionIdentity & BoardColumnData} options Identity plus payload fields.
 * @returns {BoardColumnContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineBoardColumn
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineBoardColumn(
  options: ContributionIdentity & BoardColumnData
): BoardColumnContribution {
  return envelope("boardColumn", options);
}

/**
 * @description Defines a `toolbarAction` contribution.
 * @param {ContributionIdentity & ToolbarActionData} options Identity plus payload fields.
 * @returns {ToolbarActionContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineToolbarAction
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineToolbarAction(
  options: ContributionIdentity & ToolbarActionData
): ToolbarActionContribution {
  return envelope("toolbarAction", options);
}

/**
 * @description Defines a `statusItem` contribution.
 * @param {ContributionIdentity & StatusItemData} options Identity plus payload fields.
 * @returns {StatusItemContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineStatusItem
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineStatusItem(
  options: ContributionIdentity & StatusItemData
): StatusItemContribution {
  return envelope("statusItem", options);
}

/**
 * @description Defines a `chatCard` contribution.
 * @param {ContributionIdentity & ChatCardData} options Identity plus payload fields.
 * @returns {ChatCardContribution} The contribution envelope.
 * @throws {Error} When `id` is missing or empty.
 * @function defineChatCard
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function defineChatCard(
  options: ContributionIdentity & ChatCardData
): ChatCardContribution {
  return envelope("chatCard", options);
}

/**
 * @description Human-readable descriptions for the generic contribution kinds.
 * @const KIND_DESCRIPTIONS
 * @memberOf module:integrations.plugins.sdk.kinds
 */
const KIND_DESCRIPTIONS: Record<GenericContributionKind, string> = {
  command: "A command-palette command",
  settingsSection: "A contributed settings section",
  inspectorTab: "A contributed inspector tab",
  boardSource: "A board data source",
  boardColumn: "A board column",
  toolbarAction: "A toolbar action",
  statusItem: "A status-bar item",
  chatCard: "A chat card renderer",
};

/**
 * @description Builds the {@link ContributionKindDefinition} list for the
 * generic kinds, marked `base: false` with human-readable descriptions.
 * @returns {ContributionKindDefinition[]} One descriptor per generic kind.
 * @function genericKindDefinitions
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function genericKindDefinitions(): ContributionKindDefinition[] {
  return GENERIC_CONTRIBUTION_KINDS.map((kind) => ({
    kind,
    base: false,
    description: KIND_DESCRIPTIONS[kind],
  }));
}

/**
 * @description Narrows a kind string to a {@link GenericContributionKind}.
 * @param {string} kind Kind to test.
 * @returns {boolean} `true` when `kind` is one of the generic kinds.
 * @function isGenericContributionKind
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function isGenericContributionKind(
  kind: string
): kind is GenericContributionKind {
  return (GENERIC_CONTRIBUTION_KINDS as readonly string[]).includes(kind);
}

/**
 * @description Narrows an unknown value to a {@link GenericContribution}.
 * @summary Checks that the value is an object with a string `id` and a `kind`
 * recognized as a generic contribution kind.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when `value` looks like a generic contribution.
 * @function isGenericContribution
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function isGenericContribution(
  value: unknown
): value is GenericContribution {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { kind?: unknown; id?: unknown };
  return (
    typeof candidate.id === "string" &&
    typeof candidate.kind === "string" &&
    isGenericContributionKind(candidate.kind)
  );
}

/**
 * @description Creates a {@link ContributionKindRegistry} that knows the six
 * base UI kinds plus every generic kind.
 * @returns {ContributionKindRegistry} A registry seeded with base and generic kinds.
 * @function createGenericKindRegistry
 * @memberOf module:integrations.plugins.sdk.kinds
 */
export function createGenericKindRegistry(): ContributionKindRegistry {
  const registry = createContributionKindRegistry();
  registry.registerMany(genericKindDefinitions());
  return registry;
}
