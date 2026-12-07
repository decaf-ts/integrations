/**
 * @description Type-only backend-contract pass-through for plugin authors.
 * @summary Re-exports the backend plugin contract from
 * `@decaf-ts/integrations/plugins` without adding a runtime dependency on it.
 * Import the runtime guards directly from `@decaf-ts/integrations/plugins`.
 * @namespace plugins.sdk.backend
 * @memberOf module:integrations
 */
export type * from "../backend";
