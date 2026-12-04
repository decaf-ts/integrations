/**
 * @namespace plugins
 * @summary Plugin contracts, generic SDK, scaffolder CLI, and BI dashboard embeds.
 * @description Entry point for `@decaf-ts/integrations/plugins`. Aggregates the
 * shared DOM-free contract, the backend plugin harness contract, the generic
 * authoring SDK, the plugin scaffolder CLI, and both BI tool plugins (Kibana +
 * Superset), which implement the exact same `DashboardEmbedPlugin` API.
 *
 * Dedicated subpaths remain available for consumers that want only one surface:
 * `@decaf-ts/integrations/plugins/sdk` and
 * `@decaf-ts/integrations/plugins/cli`.
 * @memberOf module:integrations
 */
export * from "./contract";
export * from "./harness";
export * from "./sdk";
export * from "./kibana";
export * from "./superset";
export {
  DEFAULT_TEMPLATE_SOURCE,
  computeTemplateDigest,
  createTemplateSource,
  extractTarGz,
  planScaffold,
  readTemplateManifest,
  renderTemplateString,
  renderTemplateTree,
  runCli,
  scaffoldPlugin,
} from "./cli";
export type {
  CliIo,
  LocalTarballTemplateSourceConfig,
  LocalTemplateSourceConfig,
  GithubTemplateSourceConfig,
  ScaffoldIdentity,
  ScaffoldOptions,
  ScaffoldPlan,
  ScaffoldResult,
  TemplateIntegrity,
  TemplateManifest,
  TemplateResolution,
  TemplateSource,
  TemplateSourceOptions,
  TemplateSourceSelection,
  TemplateVariables,
} from "./cli";
