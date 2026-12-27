/**
 * @deprecated The organization authorization services now live in
 * `./services/<service>.service.ts` (one file per aggregate). This module is a
 * compatibility re-export kept for existing deep imports; import from
 * `@decaf-ts/integrations/namespaces/services` or `@decaf-ts/integrations/namespaces`
 * instead.
 */
export * from "./services";
export { transactional } from "@decaf-ts/core";
