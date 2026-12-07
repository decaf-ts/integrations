import type {
  FlowStepContribution,
  GeneratorContribution,
  LocaleNamespaceContribution,
  PageContribution,
  PanelContribution,
  PluginContribution,
  PluginContributionKind,
  PluginContributionOfKind,
} from "@decaf-ts/ui-decorators/plugin";
import type {
  FlowOptions,
  GeneratorOptions,
  LocaleOptions,
  PageOptions,
  PanelOptions,
} from "@decaf-ts/ui-decorators/plugin";

/**
 * @description Shared model for a panel contribution.
 * @summary Typed alias of the standalone plugin API `PanelContribution`, kept
 * under a plugin-authoring name so the SDK can expose contribution models from
 * one import.
 * @typedef {Object} PanelModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type PanelModel = PanelContribution;

/**
 * @description Shared model for a page contribution.
 * @typedef {Object} PageModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type PageModel = PageContribution;

/**
 * @description Shared model for a flow-step contribution.
 * @typedef {Object} FlowModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type FlowModel = FlowStepContribution;

/**
 * @description Shared model for a locale namespace contribution.
 * @typedef {Object} LocaleModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type LocaleModel = LocaleNamespaceContribution;

/**
 * @description Shared model for a build-time generator contribution.
 * @summary Typed alias of the standalone plugin API `GeneratorContribution`,
 * kept under a plugin-authoring name so the SDK exposes every contribution
 * model from one import.
 * @typedef {Object} GeneratorModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type GeneratorModel = GeneratorContribution;

/**
 * @description Shared model for any contribution kind.
 * @typedef {Object} ContributionModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type ContributionModel = PluginContribution;

/**
 * @description Union of every contribution model, narrowed by `kind`.
 * @typedef {Object} ContributionModelOfKind
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type ContributionModelOfKind<K extends PluginContributionKind> =
  PluginContributionOfKind<K>;

/**
 * @description Builds a panel contribution model.
 * @summary Convenience factory for code that constructs contributions
 * imperatively; decorator-authored panels use `@panel` instead.
 * @param {PanelOptions} options Panel fields.
 * @returns {PanelContribution} A panel contribution.
 * @function createPanelModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function createPanelModel(options: PanelOptions): PanelContribution {
  return { ...options, kind: "panel" };
}

/**
 * @description Builds a page contribution model.
 * @param {PageOptions} options Page fields.
 * @returns {PageContribution} A page contribution.
 * @function createPageModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function createPageModel(options: PageOptions): PageContribution {
  return { ...options, kind: "page", id: options.id ?? options.path };
}

/**
 * @description Builds a flow-step contribution model.
 * @param {FlowOptions} options Flow fields.
 * @returns {FlowStepContribution} A flow contribution.
 * @function createFlowModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function createFlowModel(options: FlowOptions): FlowStepContribution {
  return {
    ...options,
    kind: "flow",
    id: options.id ?? `${options.phase}:${options.component ?? "step"}`,
  };
}

/**
 * @description Builds a locale namespace contribution model.
 * @param {LocaleOptions} options Locale fields.
 * @returns {LocaleNamespaceContribution} A locale contribution.
 * @function createLocaleModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function createLocaleModel(
  options: LocaleOptions
): LocaleNamespaceContribution {
  return { ...options, kind: "locale", id: options.id ?? options.namespace };
}

/**
 * @description Builds a build-time generator contribution model.
 * @summary Convenience factory for code that constructs generator
 * contributions imperatively; decorator-authored generators use `@generator`
 * instead. The `handler` defaults to `"generator"` and the contribution id
 * defaults to `${phase}:${handler}` when not supplied.
 * @param {GeneratorOptions} options Generator fields.
 * @returns {GeneratorContribution} A generator contribution.
 * @function createGeneratorModel
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function createGeneratorModel(
  options: GeneratorOptions
): GeneratorContribution {
  const handler = options.handler ?? "generator";
  return {
    ...options,
    kind: "generator",
    id: options.id ?? `${options.phase}:${handler}`,
    handler,
  };
}
