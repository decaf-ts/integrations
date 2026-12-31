# Feature flags

`@decaf-ts/integrations/feature-flags` is the platform layer for feature gating:

- OpenFeature-shaped types plus a synchronous, snapshot-backed `FeatureFlagEngine`;
- `FeatureFlagRuntime` as the process-wide client holder used lazily by decorators;
- providers: environment, repository, engine manifest, composite, noop, mutable
  in-memory, structural OpenFeature adapter, and OFREP 0.4 (single + bulk,
  ETag/304, `eventStreams`);
- composition gates: access rows, auth roles/claims, account plan/config,
  prerequisites (cycle-safe), and deterministic `targetingKey` rollout;
- target-aware `@featureFlag` plus `featureRoute`, `featureService`,
  `featureRender`, and `featureHide` (`featureAuth` is a deprecated legacy
  metadata alias, not auth — see [Auth, namespaces, and `@featureAuth`](#auth-namespaces-and-featureauth-q1));
- import-time Decoration extensions on existing decorators and inert
  route-gate metadata (`for-http/server`) shared with the framework adapters;
- Nest module/bootstrap (`./feature-flags/nest`) and Express helper
  (`./feature-flags/express`) with default route-gate evaluators;
- cache/TTL/polling refresh, event streams, shared-repository and optional
  Redis pub/sub invalidation;
- audit trail, metrics, and readiness/health surfaces, documented operationally
  in the [feature-flags production runbook](../runbooks/feature-flags.md);
- separate Angular DI/signals surface `@decaf-ts/for-angular/feature-flags`
  (never imported by this package).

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

## Import-time Decoration extension (Q2)

Importing `@decaf-ts/integrations/feature-flags` registers append-only,
idempotent `Decoration.for(existingKey).extend(...)` extensions on existing
decorators — there is no setup call. `registerFeatureFlagDecoratorExtensions()`
is exported for explicit/idempotent reuse and `FEATURE_FLAG_EXTENSION_KEYS`
lists the extended keys:

- persistence and injection: `@table`, `@column`, `@query`, `@auth`,
  `@injectable`, `@inject`, `@service`, core/for-http `@route`;
- validation decorators (all `ValidationKeys` except `REFLECT`);
- UI decorators: `@uielement`, `@uiprop`, `@uichild`, `@visibleIf`,
  `@hideOn`, `@hideFor`, `@showFor`, `@renderIf`, `@uiguard`.

When a decorated class/member carries `@featureFlag` metadata, the extension
reconciles/attaches the feature gate metadata for the existing decorator target
(model boot/bulk or request route gate, field visibility gate, and so on) in
either declaration order. Without feature metadata the extension is a no-op;
existing decorator signatures and metadata output are unchanged. `@featureFlag`
remains the sole explicit rule carrier, and stacked `@featureFlag` decorators
still AND. Import the feature-flags entry before defining decorated classes;
`integrations/package.json#sideEffects` lists the index and extensions modules
so bundlers retain the registration even when only types/subpaths appear used.

## Module placement and server wiring (Q4)

- **Engine/decorators/services:** `@decaf-ts/integrations/feature-flags`
  (plus `./feature-flags/readers`, `./feature-flags/invalidation`) — no Angular
  dependency.
- **Nest:** `@decaf-ts/integrations/feature-flags/nest` — `FeatureFlagModule`
  and route-gate status. Loads the optional `@decaf-ts/for-nest` peer lazily
  (or accepts an injected `routeGates` module) and reports a controlled
  `UnsupportedError` when the peer is missing; no static import of optional Nest
  peers and nothing Angular.
- **Express:** `@decaf-ts/integrations/feature-flags/express` —
  `installFeatureFlagExpressRouteGateEvaluator` and status; loads the optional
  `@decaf-ts/for-express` peer lazily (or accepts an injected `routeGates`
  module). Nothing Angular.
- **Angular:** `@decaf-ts/for-angular/feature-flags` is the separate
  Angular-DI/signals entry (`provideFeatureFlags`,
  `featureFlagAdapterFromClient`, `FeatureFlagsService`, `[dcfFeatureFlag]`,
  loading state). `for-angular/src/lib/**` never imports
  `@decaf-ts/integrations`; the bundle wall stays intact and the app connects
  the two outside `src/lib/**`.

Both framework helpers **install a default route-gate evaluator** backed by
`FeatureFlagRuntime.client()`, so apps never need to call
`setRouteGateEvaluator`. Explicit provider/client config or an externally
installed evaluator is preserved (`force: true` replaces it), and missing,
uninitialized, disabled, or throwing evaluations deny (404 by default, 403 via
`hideAs`; bootstrap-phase gates keep bootstrap semantics). Plain-object
evaluation contexts are forwarded; raw request objects are not treated as an
`EvaluationContext`.

```ts
// Nest: import `@decaf-ts/for-nest` first, then register the module.
import { Module } from "@nestjs/common";
import {
  FeatureFlagModule,
  getFeatureFlagNestStatus,
} from "@decaf-ts/integrations/feature-flags/nest";

@Module({ imports: [FeatureFlagModule.forRoot()] })
export class AppModule {}

// `FeatureFlagModule.forRoot()` installs the default evaluator during Nest
// module initialization (the optional `@decaf-ts/for-nest` peer loads lazily);
// `forRoot({ client?, force?, routeGates? })` installs or overrides it explicitly.
// For non-Nest bootstrapping, `await installFeatureFlagNestRouteGateEvaluator()`.
const status = getFeatureFlagNestStatus(); // { ready, provider, routeGate, checkedAt }
```

```ts
// Express: install before serving requests (async because the optional peer
// resolves lazily).
import {
  getFeatureFlagExpressStatus,
  installFeatureFlagExpressRouteGateEvaluator,
} from "@decaf-ts/integrations/feature-flags/express";

await installFeatureFlagExpressRouteGateEvaluator();
// optional: { client, force, routeGates }
const status = getFeatureFlagExpressStatus();
```

## Auth, namespaces, and `@featureAuth` (Q1)

- `@featureAuth` is **deprecated** and is a legacy feature-flag rule/intent
  alias only. It records the deprecated `FEATURE_FLAG_AUTH_KEY`
  (`"feature-flags:auth"`) metadata for v5 compatibility, registers its rule
  keys, and invokes the route-gate extension hook, but it is **not** an auth
  mechanism, **not** a feature+auth or feature+namespace combiner, and adds no
  route-gate/enforcement metadata. `FEATURE_FLAG_AUTH_KEY` remains exported for
  metadata compatibility (deprecated).
- Auth/namespaces and feature flags stay independent and stack in either
  decorator order: use `@auth`/`@uiguard` for auth, `@namespace(...)` for
  namespace scope, and `@featureFlag(...)` for flag evaluation. No combined
  feature+auth/namespace decorator exists or is required, and feature flags
  never import `integrations/src/namespaces`, Keycloak/JWT, or auth guards.
- Apps wanting auth-context-driven flags build the OpenFeature
  `EvaluationContext` themselves and may compose the feature-flag-owned context
  gate providers around their base provider:

```ts
import {
  AccountGateProvider,
  AccessGateProvider,
  AuthGateProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  type EvaluationContext,
} from "@decaf-ts/integrations/feature-flags";

const context: EvaluationContext = {
  targetingKey: principal.id,
  user: { id: principal.id, roles: principal.roles, namespaces: principal.namespaces },
  account: { id: account.id, plan: account.plan, config: account.config },
  namespace: requestNamespace,
};

const base = new EnvironmentFeatureFlagProvider({ registry });
const provider = new AccountGateProvider(
  new AccessGateProvider(
    new AuthGateProvider(base, { rules: { "billing-v2": { roles: ["admin"] } } }),
    accessChecker, // app-supplied FeatureFlagAccessChecker.isGranted
  ),
  { rules: { "billing-v2": { plans: ["pro"] } } },
);

const engine = new FeatureFlagEngine({ provider, keys: ["billing-v2"] });
await engine.initialize();
FeatureFlagRuntime.useClient(engine);
// per request (safe: never mutate a shared engine's context):
//   warm/refresh the request snapshot and evaluate with the explicit context
await engine.refresh(context); // or await engine.warm(context)
const details = engine.getBooleanDetails("billing-v2", false, context);
// decorators/UI gates: pass globalProps.evaluationContext = context
// route gates: pass the plain EvaluationContext on RouteGateContext.context
// For a fully request-scoped engine/client, construct and initialize it per request
// instead of calling engine.setContext(context) on the shared process-wide engine.
```

`AuthGateProvider`/`AccountGateProvider` read roles/claims/account from the
app-supplied `EvaluationContext`; `AccessGateProvider` requires an app-supplied
checker and subject. Keys without a configured rule pass through to the wrapped
provider; when a rule exists, missing required context/subject fields fail
closed with a composition gate (`reason: "DISABLED"`). Decorators stay
independent: place `@auth`/`@namespace`/`@uiguard` and `@featureFlag` in either
order. Do not use `@featureAuth` for auth or combined gating.

## Boot filter

`featureFlagBootFilter(client?, context?)` returns a `Service.boot` filter that
reads the service/model gate and skips disallowed services before they are
instantiated. A filter failure is fatal (fail closed).

## Repository failure policy

`FeatureFlagService` accepts `repositoryFailurePolicy: "fail-closed" | "ignore"`.
The default surfaces a repository read failure and fails initialization/refresh;
`ignore` retains the last-known-good snapshot only within `maxStaleMs` (defaults
to `cacheTtlMs`) and reports through `onRepositoryError`, then falls back to
safe defaults. Snapshots are deep-cloned and swapped atomically; `cacheTtlMs`,
`maxStaleMs`, and `refreshSnapshot()`/`refreshNow()` control staleness.

## Cache, refresh, and invalidation (Q6/Q7/Q8)

- **TTL:** `FEATURE_FLAG_DEFAULT_TTL_MS = 60_000` for `FeatureFlagService`
  (`cacheTtlMs`) and `RepositoryFeatureFlagProvider` (`ttlMs`). `0` is an
  explicit no-cache opt-out. `FEATURE_FLAG_DEFAULT_MAX_STALE_MS = 60_000`
  (defaults to the TTL) bounds `"ignore"`-mode staleness.
- **Polling:** opt-in (`polling: false` by default) with
  `FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS = 60_000`; staleness is bounded by
  `min(ttlMs, pollIntervalMs)`. `FeatureFlagRefreshScheduler` exposes
  `start`/`stop`/`refresh`, dedupes in-flight refreshes, diffs snapshots into
  refresh/change/error events, and unrefs timers.
- **Outage default (Q7):** fail-closed. A failed refresh clears the snapshot,
  marks status `ERROR`, emits an error event, and subsequent reads return
  fail-closed defaults (never stale beyond TTL). `repositoryFailurePolicy:
  "ignore"` + `onRepositoryError` is the supported opt-in degraded mode and is
  still bounded by `maxStaleMs`.
- **Atomic swaps:** concurrent callers share one in-flight refresh; a complete
  new snapshot map replaces the old atomically so synchronous getters never see
  partial state. `FeatureFlagService.isEnabled()` enforces `cacheTtlMs`: when the
  snapshot is expired it returns `false` fail-closed and triggers a background
  `ttl-expired` refresh (matching `FeatureFlagEngine.computeDetails`), rather
  than serving stale values. Only the opt-in `repositoryFailurePolicy:
  "ignore"` degraded mode may serve the last-known-good snapshot, and only
  within `maxStaleMs`.
- **Explicit invalidation:** `FeatureFlagRuntime.refresh(context?, reason?)`,
  `FeatureFlagRuntime.invalidate()` (reason `"invalidation"`), and
  `FeatureFlagRuntime.attachInvalidation(adapter)` / `detachInvalidation()`.
- **Multi-instance baseline (Q6):** `SharedRepositoryInvalidation` polls a
  shared repository/revision source bounded by `min(intervalMs, ttlMs)`
  (default 60 s); per-instance TTL expiry remains the hard staleness bound.
- **Optional Redis pub/sub:** `RedisPubSubInvalidation` lives in the
  `./feature-flags/invalidation` export behind the existing optional `redis`
  peer (lazy load or injected client/factory). Channel default
  `decaf:feature-flags:invalidation`; notification payloads only (never flag
  values), same-instance echoes suppressed, failures surface as runtime error
  events without breaking evaluation.
- **OFREP `eventStreams` (Q8):** `OfrepProvider` parses `eventStreams` from
  single/bulk responses. `changeDetection: "polling"` (default) exposes streams
  while the runtime/scheduler poll drives refresh; `"sse"` is opt-in (connects
  when streams are advertised and streaming fetch is supported, re-fetches on
  `refetchEvaluation` with `flagConfigEtag`/`flagConfigLastModified`, reconnects
  with `Last-Event-ID`); `"none"` ignores streams. Event-stream URLs must use
  `http:`/`https:` and share the configured `baseUrl` origin by default (or an
  explicit `eventStreamAllowedOrigins` operator allowlist); cross-origin streams
  never receive sensitive provider headers (`Authorization`, API-key, cookie, or
  token headers), and stream fetches reject redirects. Only server-validated 304
  reuses cache.

```ts
import {
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
  FeatureFlagRuntime,
  OfrepProvider,
  SharedRepositoryInvalidation,
} from "@decaf-ts/integrations/feature-flags";

await FeatureFlagRuntime.configure({
  provider: new OfrepProvider({ baseUrl: "https://flags.example" }),
  keys: ["billing.v2"],
  polling: true,
  pollIntervalMs: FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  ttlMs: FEATURE_FLAG_DEFAULT_TTL_MS,
});

// source: a shared repository snapshot/revision function (or object with
// snapshot/fingerprint/revision/resolveFeatureFlags, or a function)
const invalidation = new SharedRepositoryInvalidation(
  () => flagService.snapshot(),
  { intervalMs: 60_000, ttlMs: FEATURE_FLAG_DEFAULT_TTL_MS },
);
FeatureFlagRuntime.attachInvalidation(invalidation);
```

`FeatureFlagEngine`, `FeatureFlagRuntime`, and `FeatureFlagService` expose plain
`refresh`/`change`/`error` events via `subscribe` (engine/runtime also offer
`onRefresh`/`onChange`), consumed by the Angular surface and invalidation
adapters.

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

## Extension points: bring your own config/provider

The decorator/gate metadata is independent of the active provider: `@featureFlag`
stores rules only and every predicate/view reads the runtime client lazily at
evaluation time. Swapping providers or clients therefore never changes decorator
signatures, gate metadata, route gates, or boot keys. The swap points are:

- `FeatureFlagRuntime.configure({ provider, keys, domain })` — installs and
  initializes a `FeatureFlagEngine` over your provider;
- `FeatureFlagRuntime.useClient(client)` — injects an already-built client
  (including an existing OpenFeature-compatible client object);
- `FeatureFlagRuntime.register(...keys)` / `FeatureFlagRuntime.refresh(context?)`
  — add keys and re-warm snapshots;
- `new FeatureFlagEngine({ provider, keys, domain })` — build an engine directly
  without using the process-wide runtime holder;
- `new OpenFeatureProvider(existingProvider)` — structurally wrap any standard
  OpenFeature provider (no vendor SDK import is required).

There is no hard vendor or config-source dependency: providers implement the
structural `FeatureFlagProvider` contract, and composition gates preserve the
wrapped provider's lifecycle (`initialize`, `shutdown`, `onContextChanged`,
`track`).

### Composing engine-config, capability, environment, repository and OFREP

`CompositeFeatureFlagProvider` resolves left to right; the first provider that
resolves a key wins (an explicit `false` is a resolution). A provider that
treats a key as missing (`FLAG_NOT_FOUND`/undefined error) or throws is skipped.
For example, repository overrides > engine-config manifest > capability manifest
> OFREP:

```ts
import {
  CompositeFeatureFlagProvider,
  EngineManifestFeatureFlagProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagRuntime,
  OfrepProvider,
  RepositoryFeatureFlagProvider,
  engineCapabilityFlagRegistry,
} from "@decaf-ts/integrations/feature-flags";

const environment = new EnvironmentFeatureFlagProvider({ source: env });
const engineManifest = new EngineManifestFeatureFlagProvider({
  features: ["billing.v2"],
  flags: { "billing.internalNote": true },
});
const capabilityManifest = new EnvironmentFeatureFlagProvider({
  registry: engineCapabilityFlagRegistry(capability),
});
const repository = new RepositoryFeatureFlagProvider(flagRepository, {
  fallback: environment,
  failurePolicy: "fail-closed",
});
const ofrep = new OfrepProvider({ baseUrl: "https://flags.example" });

const provider = new CompositeFeatureFlagProvider([
  repository,
  engineManifest,
  capabilityManifest,
  ofrep,
]);

await FeatureFlagRuntime.configure({
  provider,
  keys: ["billing.v2", "billing.internalNote", "engineLocalCodeMode"],
  domain: "billing",
});
```

An engine capability manifest can be fed into composition through
`engineCapabilityFlagRegistry(manifest)` as above (or directly into
`EngineManifestFeatureFlagProvider(registry)`), while
`EngineCapabilityFeatureFlagService` keeps deriving its own flags exclusively
from the manifest and failing closed on undeclared engines/features. A custom
provider only needs the structural `FeatureFlagProvider` methods
(`metadata` plus `resolveBooleanEvaluation`/`resolveStringEvaluation`/
`resolveNumberEvaluation`/`resolveObjectEvaluation`; an optional
`resolveEvaluation` serves the raw snapshot path).

### Per-context snapshots and fail-closed refresh

`FeatureFlagEngine` serves synchronous getters from per-context snapshots.
Warm a context with `warm(context)`/`refresh(context)` and pass the same
explicit context to getters (`getBooleanDetails(key, false, context)`) for
request-scoped evaluation; `setContext(context)` mutates the engine's current
context and is only safe on a request-scoped/owned engine, never on a shared
process-wide one. Each refresh builds a complete new map and swaps it
atomically, so concurrent reads never see a partially built snapshot. Provider
failures are recorded as error entries that resolve to caller defaults (never
stale or partial values), and a failed initialization clears prior snapshots.
`FeatureFlagRuntime.context()` exposes the active client's current context, and
decorators/UI gates accept a per request/render override through
`globalProps.evaluationContext` (or `globalProps.featureFlagContext`).

### Vendor adapters, OpenFeature, and OFREP (Q9)

Supported remote control-plane surface: **OFREP 0.4 over HTTP** (`OfrepProvider`)
plus the structural **OpenFeature** wrapper (`OpenFeatureProvider`, and
`FeatureFlagRuntime.useClient(client)` for a compatible client). No vendor is
named in code; swapping the control plane never changes decorators or gates.

- `@openfeature/server-sdk` contract target is latest stable 1.x, pinned
  **test-only** as a devDependency (`1.23.0` in this package); there is no hard
  runtime dependency in `integrations/package.json`. An optional peer is added
  only if a web SDK is exercised.
- Supported SDK path: wrap a real SDK provider with `new OpenFeatureProvider(provider)`
  and use it in a `FeatureFlagEngine`/`FeatureFlagRuntime.configure(...)`.
  Direct `useClient(sdkClient)` with the async server SDK `Client` is
  unsupported (Decaf clients are synchronous); record that limit rather than
  casting around it.
- OFREP 0.4 conformance (single/bulk types, error mapping, HTTP statuses,
  ETag/304, `codeDefaultFlag`, `eventStreams`) is recorded PASS in
  [`workdocs/feature-flags-ofrep-conformance.md`](../feature-flags-ofrep-conformance.md)
  with deliberate deviations D1–D10 (D1: `codeDefaultFlag` through the engine
  returns a typed fail-closed default with `TYPE_MISMATCH` until a follow-up).

**Native vendor adapters are a non-goal.** Vendors considered — LaunchDarkly,
Unleash, Flagsmith, GrowthBook, ConfigCat, Split, Optimizely, Statsig, PostHog,
and cloud App Configuration — are supported only through OpenFeature/OFREP.
Non-goals: native vendor SDK adapters/clients/models/decorators, vendor-specific
advanced features or analytics, hard runtime vendor dependencies, vendor-pinned
singletons, and any vendor adapter built by default.

Revisit triggers: evidenced customer or board demand, OFREP 0.4 / OpenFeature
1.x protocol gaps, a real conformance/interoperability blocker, or a major
ecosystem shift. A revisit is a decision to evaluate — not approval to build.
Any board-selected vendor adapter becomes a **separately scoped plan** with its
own acceptance criteria and guardrails; none is built by default. Local/config
sources (environment, repository, engine-config/capability manifests,
`CompositeFeatureFlagProvider`, in-memory/noop) remain supported and composable.

## Operations: audit, metrics, readiness, and runbook

See the [feature-flags production runbook](../runbooks/feature-flags.md) for
default-deny behavior, disabled/errored flag diagnosis, cache/invalidation
behavior, and the incident checklist.

- **Audit:** `FeatureFlagService.create/update/delete` populate
  `createdBy`/`updatedBy` from the operation context and record a
  `FeatureFlagAudit` entry (`flagKey`, `action`, `actor`, `enabled`,
  `previous`/`next` sanitized snapshots, `changes`, `source`, `createdAt`).
  Entries persist best-effort to `feature_flag_audits` and stay available in a
  bounded in-memory trail via `listAuditTrail(flagKey?)`; secret-like keys are
  redacted.
- **Metrics:** `featureFlagMetrics` records evaluation labels (`flagKey`,
  `variant`, `reason`, `errorCode`, `provider`, `domain`, `source`,
  `latencyMs`) and route-gate denials (`keys`, `match`, `reason`, `errorCode`,
  `status`, `provider`, `framework`, `latencyMs`). No PII, context, request
  bodies, or secrets are recorded. Use `registerSink`, `snapshot()`,
  `renderPrometheus()`, or `createFeatureFlagMetricsHandler()`; engines record
  automatically and external clients can be wrapped with
  `instrumentFeatureFlagClient(client)`.
- **Readiness:** `getFeatureFlagReadiness({ routeGate: getFeatureFlagNestStatus
  | getFeatureFlagExpressStatus, framework, service? })` and
  `createFeatureFlagReadinessHandler(...)` report provider, route-gate, and
  service status (`200` when ready, `503` otherwise; provider, route-gate, and
  nested Nest/Express provider-status errors are sanitized and truncated).
  Ready requires provider `READY`, an installed route-gate evaluator, and a
  `READY` service when supplied.

## Resolved production decisions (Q1–Q9)

| Q | Decision |
| --- | --- |
| Q1 | `@featureAuth` is deprecated and metadata-only (legacy rule/intent alias, not auth, not a combiner). `FEATURE_FLAG_AUTH_KEY` stays exported (deprecated). Auth, namespaces, and feature flags stack independently; optional auth-context gate providers are app-supplied. |
| Q2 | `@featureFlag` stays the sole explicit rule carrier; existing decorators gain feature behavior only through append-only, idempotent import-time `Decoration.for(existingKey).extend(...)` extensions; stacked `@featureFlag` ANDs. |
| Q3 | Angular reactive refresh/loading is a separate `@decaf-ts/for-angular/feature-flags` export using a frontend-safe contract; no `@decaf-ts/integrations` import in `for-angular/src/lib/**` and no bundle-wall exception. |
| Q4 | Nest module/Express helper install the route-gate evaluator by default, backed by `FeatureFlagRuntime.client()`; explicit provider/client or external evaluator wins; missing/uninitialized/disabled/throwing evaluations deny (404 default, 403 via `hideAs`). |
| Q5 | While async flags are not warm, gated content shows an explicit loading/unknown state by default (configurable), never silently renders gated content; `hideWhileLoading: true` is an explicit default-hidden opt-in; evaluation stays fail-closed. |
| Q6 | Default TTL 60 000 ms (0 = no-cache); polling opt-in with 60 000 ms default; staleness bounded by `min(TTL, poll)`. Multi-instance baseline is shared-repository/revision polling plus provider streams, with optional Redis pub/sub; no mandatory Redis. |
| Q7 | Production default is fail-closed (no stale values beyond TTL). `repositoryFailurePolicy: "ignore"` + `onRepositoryError` is the supported opt-in degraded mode, bounded by `maxStaleMs` (defaults to TTL). |
| Q8 | Polling refresh is the baseline for OFREP `eventStreams`; SSE is opt-in when advertised and supported; no stale values beyond TTL. |
| Q9 | Native vendor adapters are a non-goal; support is OpenFeature/OFREP only. `@openfeature/server-sdk` 1.x is test-only; revisit triggers are documented and any vendor adapter is a separately scoped plan. |

## FAQ and known issues

- **Is `featureHide` a DOM hide gate?** No. It is a deprecated alias of
  render-remove and emits a `"show"` UI gate (contract 6.5). Use
  `ui-decorators` for DOM-level hide behavior.
- **Does `@featureAuth` enforce auth?** No. It is deprecated metadata only
  (`feature-flags:auth`, no enforcement, no combiner); use `@auth`/`@uiguard`
  for auth, `@namespace` for namespace scope, and `@featureFlag` for flags.
- **Which names are current vs deprecated?** Primary: `featureFlag`,
  `featureRoute`, `featureService`, `featureRender`. Deprecated:
  `featureHide` (render-remove alias, still emits `"show"`), `featureAuth`
  (legacy metadata alias), `featureFlags`, `renderIfFeature`, `hideOnFeature`,
  `blockFeatureOperations`.
- **Where do Nest/Express route-gate helpers live?** In this package:
  `@decaf-ts/integrations/feature-flags/nest` (`FeatureFlagModule`,
  `getFeatureFlagNestStatus`) and
  `@decaf-ts/integrations/feature-flags/express`
  (`installFeatureFlagExpressRouteGateEvaluator`,
  `getFeatureFlagExpressStatus`). Both install the evaluator by default.
- **Where is the Angular feature-flag surface?** `@decaf-ts/for-angular/feature-flags`
  only (never imported by this package or `for-angular/src/lib/**` from here).
- **Why is a flag disabled?** Check the truth table above and the provider key:
  keys are opaque/raw; environment flags need the `FEATURE_FLAG__` prefix.
- **Are flags read from the environment for `EngineCapabilityFeatureFlagService`?**
  No. It reads only the capability manifest and fails closed on undeclared
  engines/features; `syncFromEnvironment()` throws an `InternalError`.
- **How do I make a repository failure non-fatal during refresh?** Set
  `repositoryFailurePolicy: "ignore"` and supply `onRepositoryError`.
- **What subject scopes exist for access rows?** `FeatureFlagAccessSubjectType`
  supports `user`, `account`, `namespace`, `model`, `route`, and `ui`.
