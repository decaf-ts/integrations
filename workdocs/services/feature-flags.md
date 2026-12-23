# Feature flags

`@decaf-ts/integrations/feature-flags` is the platform layer for feature gating:

- OpenFeature-shaped types plus a synchronous, snapshot-backed `FeatureFlagEngine`;
- `FeatureFlagRuntime` as the process-wide client holder used lazily by decorators;
- providers: environment, repository, engine manifest, composite, noop, mutable
  in-memory, structural OpenFeature adapter, and OFREP (single + bulk, ETag/304);
- composition gates: access rows, auth roles/claims, account plan/config,
  prerequisites (cycle-safe), and deterministic `targetingKey` rollout;
- target-aware `@featureFlag` plus `featureRoute`, `featureService`,
  `featureRender`, `featureHide`, and `featureAuth`;
- `featureFlagBootFilter` for `core.Service.boot`;
- inert route-gate metadata (`for-http/server`) shared with the Nest/Express
  adapters.

## Environment path

Environment flags live under the `featureFlag` tree and load from
`FEATURE_FLAG__<KEY>` (double underscore). For example `FEATURE_FLAG__BILLING_V2=true`.

Truth table: `{}` and `{ rolloutPercent: 25 }` are enabled; `false`, `0`,
`"false"`, and `{ enabled: false }` are disabled; a missing flag is disabled.

## Key policy

Provider/OpenFeature keys are opaque/raw (`billing.v2` stays `billing.v2`).
Legacy environment/DB names remain resolvable through normalized aliases.

## Gate semantics

- Model class: whole-component UI gate, `FEATURE_FLAG_MODEL_KEY`, bootstrap
  `@BlockOperations` handler, and a service boot key by default.
- Model class with `routes: "request"`: the block handler is replaced by a
  request-phase route gate; the route survives startup and is gated per request.
- Service class: boot key only.
- Controller class/method and repository `@route`/`@query` methods: request-phase
  route gates (404 by default, 403 via `hideAs`).
- Model property: per-field UI gate.
- Stacked `@featureFlag` decorators append gates and AND them, in either order.

UI gates are written under `ui.visibility-gates` (class) or
`ui.properties.<field>.visibility-gates` (field) as
`{ id, kind: "show", predicate }[]`; the predicate resolves `FeatureFlagRuntime.client()`
lazily at render time. Contract 6.5 is render-only: every feature-flag emitter
(including the deprecated `featureHide`/`hideOnFeature` aliases and
`{ ui: "hide" }`) emits `kind: "show"` (remove when the predicate fails). DOM-level
hide gates are owned by `ui-decorators` (`hideOn`/`hidden`/`hideFor`), not by
feature flags.

## Boot filter

`featureFlagBootFilter(client?, context?)` returns a `Service.boot` filter that
reads the service/model gate and skips disallowed services before they are
instantiated. A filter failure is fatal (fail closed).

## Repository failure policy

`FeatureFlagService` accepts `repositoryFailurePolicy: "fail-closed" | "ignore"`.
The default surfaces a repository read failure and fails initialization/refresh;
`ignore` keeps the environment snapshot and reports through `onRepositoryError`.
Snapshots are deep-cloned and swapped atomically; `cacheTtlMs` and
`refreshSnapshot()` control staleness.

## Basic usage

```ts
import {
  FeatureFlagRuntime,
  FeatureFlagService,
  featureFlag,
  featureFlagBootFilter,
} from "@decaf-ts/integrations/feature-flags";
import { Model } from "@decaf-ts/decorator-validation";

const flags = new FeatureFlagService();
await flags.initialize(); // environment-backed by default
flags.isEnabled("billing");

// Configure the runtime client used by decorators/providers.
await FeatureFlagRuntime.configure({ keys: ["billing", "billing.internalNote"] });

@featureFlag("billing")
class Invoice extends Model {
  @featureFlag("billing.internalNote")
  internalNote!: string;
}

// Skip gated services/models during Service.boot.
const filter = featureFlagBootFilter();
```

## Engine capability flags

`EngineCapabilityFeatureFlagService` derives flags exclusively from a served
engine capability manifest; `isEngineEnabled` / `isEngineFeatureEnabled` are
fail-closed (only `SUPPORTED` entries enable a feature).

```ts
import { EngineCapabilityFeatureFlagService } from "@decaf-ts/integrations/feature-flags";

const capabilities = new EngineCapabilityFeatureFlagService();
await capabilities.initialize({
  manifest: {
    engines: [
      {
        engineId: "local",
        capabilities: [{ feature: "codeMode", verdict: "SUPPORTED" }],
      },
    ],
    defaultEngineId: "local",
  },
});

capabilities.isEngineEnabled("local");              // true
capabilities.isEngineFeatureEnabled("local", "codeMode"); // true
capabilities.isEnabled("engineLocalCodeMode");     // true
```

## FAQ and known issues

- **Is `featureHide` a DOM hide gate?** No. It is a deprecated alias of
  render-remove and emits a `"show"` UI gate (contract 6.5). Use
  `ui-decorators` for DOM-level hide behavior.
- **Which names are current vs deprecated?** Current: `featureFlag`,
  `featureRoute`, `featureService`, `featureRender`, `featureHide`, `featureAuth`.
  Deprecated aliases: `featureFlags`, `renderIfFeature`, `hideOnFeature`,
  `blockFeatureOperations`.
- **Why is a flag disabled?** Check the truth table above and the provider key:
  keys are opaque/raw; environment flags need the `FEATURE_FLAG__` prefix.
- **Are flags read from the environment for `EngineCapabilityFeatureFlagService`?**
  No. It reads only the capability manifest and fails closed on undeclared
  engines/features; `syncFromEnvironment()` throws an `InternalError`.
- **How do I make a repository failure non-fatal during refresh?** Set
  `repositoryFailurePolicy: "ignore"` and supply `onRepositoryError`.
- **What subject scopes exist for access rows?** `FeatureFlagAccessSubjectType`
  supports `user`, `account`, `namespace`, `model`, `route`, and `ui`.
