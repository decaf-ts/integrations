/**
 * @module integrations/feature-flags/nest
 * @summary NestJS feature-flag route-gate module, runtime, and evaluator wiring.
 * @description Importing this entrypoint attempts an optional NestJS route-gate
 * installation; absence of the `@decaf-ts/for-nest` peer is handled safely.
 */
export * from "./evaluator";
export * from "./runtime";
export * from "./module";

import { installFeatureFlagNestRouteGateEvaluator } from "./runtime";

void installFeatureFlagNestRouteGateEvaluator().catch(() => {
  // The optional `@decaf-ts/for-nest` peer may be absent; importing the
  // subpath stays safe and explicit installation reports a controlled error.
});
