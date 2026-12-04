/**
 * @namespace plugins.sdk
 * @summary Generic, host-agnostic plugin authoring SDK.
 * @description Entry point for `@decaf-ts/integrations/plugins/sdk`. Re-exports
 * the standalone plugin API from `@decaf-ts/ui-decorators/plugin` together with
 * the decorator-scanning helpers, contribution models/catalog, in-memory test
 * utilities, and the bundled skill provider. Runtime imports are limited to
 * `@decaf-ts/ui-decorators/plugin`; the backend contract is type-only.
 * @memberOf module:integrations
 */
export * from "@decaf-ts/ui-decorators/plugin";
export { defineBundle, definePlugin, registerContributions } from "./define";
export type { DefineBundleOptions, DefinePluginOptions } from "./define";
export * from "./shared/index";
export * from "./testing/index";
export * from "./skills/index";
export type * from "./backend";
