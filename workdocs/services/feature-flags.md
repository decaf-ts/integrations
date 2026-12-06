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
`{ id, kind: "show" | "hide", predicate }[]`; the predicate resolves
`FeatureFlagRuntime.client()` lazily at render time. The `kind` is the UI
effect selector (contract 6.3): `"show"` is a render gate that removes the
target when the predicate is false, while `"hide"` keeps the target mounted
and sets the DOM `hidden` marker. `featureHide`/`hideOnFeature` and
`{ ui: "hide" }` emit `kind: "hide"`; `featureRender`, `featureFlag`'s default
UI mode, and `{ ui: "class" | "fields" | "render" }` emit `kind: "show"`.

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
