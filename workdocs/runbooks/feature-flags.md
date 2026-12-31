# Feature flags production runbook

Operational guide for running `@decaf-ts/integrations/feature-flags` in production: fail-closed behavior, diagnosing disabled or errored flags, cache/invalidation defaults, and the audit, metrics, and readiness surfaces.

## Default-deny (fail-closed) behavior

Feature flags are deny-by-default everywhere:

- **Missing key** -> caller default (`false` for route gates/boolean gates), `reason: "ERROR"` / `errorCode: "FLAG_NOT_FOUND"`. Route gates respond `404` unless `hideAs: 403` is set.
- **Explicitly disabled** (`enabled: false`, `"false"`, `0`, config `{ enabled: false }`) -> denies (repository/environment providers report `reason: "STATIC"`; composition gates report `reason: "DISABLED"`).
- **Uninitialized provider/runtime** -> denies (`PROVIDER_NOT_READY` / `GENERAL`); treating evaluation errors as "allow" is never supported.
- **Throwing client/evaluator** -> denies and records the denial; bootstrap-phase gates are not request-evaluated.
- **Repository refresh failure** with `repositoryFailurePolicy: "fail-closed"` (default) -> clears the snapshot, marks status `ERROR`, emits an error event, and throws `InternalError` from initialization/refresh. Reads return fail-closed defaults, never stale values beyond TTL.
- **Repository refresh failure** with `repositoryFailurePolicy: "ignore"` -> retains the last-known-good snapshot only until `maxStaleMs` (defaults to `cacheTtlMs`), reports through `onRepositoryError` and the `"error"` runtime event, and serves safe environment defaults after the stale window expires. This is the supported degraded-mode configuration; it still does not serve indefinitely stale values.

Recommended production defaults:

```ts
await FeatureFlagRuntime.configure({
  provider,                 // OFREP / repository / composite / OpenFeature client
  polling: true,
  pollIntervalMs: 60_000,
});
// or for FeatureFlagService:
await service.initialize({
  repository,
  cacheTtlMs: 60_000,
  polling: true,
  pollIntervalMs: 60_000,
  repositoryFailurePolicy: "ignore", // only for explicitly accepted degraded mode
  onRepositoryError: (error) => metrics.error("feature flag repository error", error),
});
```

## Cache and invalidation behavior (Q6/Q7)

- **Snapshot TTL**: `FEATURE_FLAG_DEFAULT_TTL_MS = 60_000` ms for `FeatureFlagService` and `RepositoryFeatureFlagProvider`. `0` is an explicit no-cache opt-out that refreshes on every async read. Staleness is bounded by `min(ttlMs, pollIntervalMs)` when polling is enabled. `FeatureFlagService.isEnabled()` fails closed (`false`) on an expired snapshot and triggers a background `ttl-expired` refresh; only the opt-in `ignore` degraded mode may retain a snapshot within `maxStaleMs`.
- **Polling refresh**: opt-in (`polling: false` by default; interval `FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS = 60_000` ms). Concurrent refresh triggers share one in-flight refresh; snapshot swaps are atomic so synchronous readers never observe a partial snapshot. Timers are `unref`'d so they do not keep the process alive.
- **Explicit invalidation**: `FeatureFlagRuntime.invalidate()` / `refresh()` for operator-initiated refresh; `FeatureFlagRuntime.attachInvalidation(adapter)` for external signals.
- **Multi-instance baseline (Q6)**: `SharedRepositoryInvalidation` polls a shared repository/revision source on an interval bounded by `min(intervalMs, ttlMs)` (default 60 s), so sibling instances observe changes within the configured bound without Redis. When no shared revision exists, per-instance TTL expiry is the hard upper bound on staleness.
- **Redis pub/sub (optional)**: `RedisPubSubInvalidation` carries invalidation notifications only (never flag values) across instances that share Redis. Attach it with `FeatureFlagRuntime.attachInvalidation(...)`; failures surface as runtime error events and never break evaluation.
- **Provider streams**: OFREP `eventStreams`/SSE refetch and `provider.subscribe()` trigger `FeatureFlagRuntime.invalidate()` with reason `"invalidation"`. Event-stream URLs must be `http:`/`https:` and same-origin with the configured `baseUrl` by default (or an explicit `eventStreamAllowedOrigins` allowlist); cross-origin streams do not receive sensitive provider headers and redirects are rejected. Events are emitted as plain `{ type: "refresh" | "change" | "error", ... }` objects with no PII.
- **Outage policy (Q7)**: production default is fail-closed (`fail-closed` + bounded TTL); `ignore` + `onRepositoryError` is supported only with an accepted `maxStaleMs` bound. Multi-instance staleness defaults to 60 s.

## Diagnosing a disabled or errored flag

1. **Check readiness first** via the readiness endpoint (below). `provider.status` should be `READY`; `ERROR`, `NOT_READY`, `STALE`, or `FATAL` means the runtime/provider or route-gate evaluator is unhealthy and evaluates fail-closed.
2. **Identify the reason** from evaluation metrics (`reason`, `errorCode`, `provider`, `variant`, `latencyMs`) or the active client's details:
   - `FLAG_NOT_FOUND` / `DEFAULT`: key is missing from the active snapshot (provider consulted, key not defined or not registered).
   - `PROVIDER_NOT_READY`: runtime/service not initialized or snapshot missing; check startup order and `FeatureFlagRuntime.configure`/`useClient`/`FeatureFlagModule.forRoot()`.
   - `TYPE_MISMATCH`: stored value cannot be coerced to the requested type.
   - `GENERAL` with `reason: "ERROR"`: refresh failed, snapshot expired (`ttlMs`), or evaluation threw.
   - `reason: "STATIC"`: disabled value from a repository/environment provider (`enabled: false`, `"false"`, `0`, or config `{ enabled: false }`). Check the `FeatureFlag` row (`enabled`, `config`) and latest audit entries.
   - `reason: "DISABLED"`: a composition gate (Auth/Account/Access/Rollout/Prerequisite) denied the flag. When a rule exists, missing required context/subject fields fail closed; keys without a configured rule pass through to the wrapped provider.
   - Route gate denial `unavailable` / `PROVIDER_NOT_READY`: no client or evaluator installed; route stays denied (404/403).
3. **Check audit trail** for recent operator changes:
   - `FeatureFlagService.listAuditTrail(flagKey?)` returns in-memory recent entries (create/update/delete, actor from context, previous/next snapshots, sanitized changes).
   - Persisted entries live in `feature_flag_audits` (`FeatureFlagAudit`). Secrets/tokens/passwords/API keys/credentials in metadata/config are redacted before recording.
   - `createdBy`/`updatedBy` on `FeatureFlag` are populated from the operation context (`user` id/string, `UUID`, or principal id). Audit persistence failures are logged and do not block the flag write; the in-memory entry is still kept.
4. **Force a refresh and re-check**: `FeatureFlagRuntime.invalidate()` / `FeatureFlagService.refreshSnapshot()`. Polling/TTL should converge within `min(ttlMs, pollIntervalMs)`; shared-repository invalidation converges within its interval.
5. **Fail-closed incident checklist**:
   - Confirm whether requests are denied by a route gate (metrics `feature_flag_route_gate_denials_total` with `by_key`/`by_reason`/`by_status`) or by missing flag data (evaluation metrics `by_flag`/`by_error_code`).
   - Verify provider health (`provider.status`, `provider.provider`, `provider.domain`) and recent errors; check repository availability/queries and outbound provider connectivity.
   - Verify the flag exists, is `enabled: true`, and has the expected env/provider precedence (repository rows win over environment defaults).
   - If a bad change caused the incident, revert the flag via `FeatureFlagService.update` with an operator context; the audit trail records actor and previous/next values.
   - Do not switch fail-closed off to restore traffic; fix provider/flag state so healthy evaluation resumes.

## Evaluation metrics and telemetry

Metrics are in-process and provider-agnostic (`FeatureFlagMetrics`, default singleton `featureFlagMetrics`). Recorded labels are limited to:

- **Evaluations**: `flagKey`, `variant` (when present), `reason`, `errorCode`, `provider`, `domain`, `source`, `latencyMs`, `evaluatedAt`.
- **Route-gate denials**: `keys`, `match`, `reason`, `errorCode`, `status` (404/403), `provider`, `framework`, `latencyMs`, `deniedAt`.

Safety: context objects, targeting keys, user/account/namespace values, request bodies, headers, and secrets are never recorded. Labels are length-bounded and control characters stripped; only whitelisted fields are captured. Register an external sink with `featureFlagMetrics.registerSink({ onEvaluation, onRouteGateDenial })` if you forward to Prometheus/OTel/Sentry; sink exceptions are swallowed so observability never breaks evaluation.

Engine evaluations are recorded automatically. For custom/external clients, wrap with `instrumentFeatureFlagClient(client)` to capture latency/reason/error metrics. Route-gate evaluators record denials automatically (Nest and Express helpers).

Expose metrics with the framework-agnostic handler (Express/Nest/Node-compatible; JSON by default, Prometheus text when `format: "prometheus"` or `Accept: text/plain`):

```ts
import {
  createFeatureFlagMetricsHandler,
  featureFlagMetrics,
} from "@decaf-ts/integrations/feature-flags";

app.get("/metrics/feature-flags", createFeatureFlagMetricsHandler());
// or JSON snapshot:
const snapshot = featureFlagMetrics.snapshot();
const prometheus = featureFlagMetrics.renderPrometheus();
```

Useful snapshot fields: `evaluations.total`, `evaluations.errors`, `evaluations.byFlag[<key>]`, `evaluations.byReason`, `evaluations.byErrorCode`, `evaluations.byProvider`, `evaluations.latencyMs` (`count/sum/avg/min/max`), `routeGate.denials`, `routeGate.byKey`, `routeGate.byReason`, `routeGate.byStatus`, and bounded `recent` events. Call `featureFlagMetrics.reset()` in tests only.

## Readiness / health endpoint

`getFeatureFlagReadiness()` reports provider status (from `FeatureFlagRuntime.client()` or an explicit client) and can consume the T1.2 route-gate status getters and `FeatureFlagService` status:

```ts
import {
  createFeatureFlagReadinessHandler,
  getFeatureFlagReadiness,
} from "@decaf-ts/integrations/feature-flags";
import { getFeatureFlagNestStatus } from "@decaf-ts/integrations/feature-flags/nest";

const readiness = getFeatureFlagReadiness({
  routeGate: getFeatureFlagNestStatus, // or getFeatureFlagExpressStatus
  framework: "nest",
  service: featureFlagService,          // optional FeatureFlagService
});
// {
//   ready: boolean,
//   status: "ready" | "not_ready",
//   provider: { status, domain?, provider?, error? },
//   routeGate?: { ...T1.2 status },
//   service?: { status, ready, ttlMs?, polling?, lastRefreshedAt? },
//   checkedAt: number
// }

app.get("/health/feature-flags", createFeatureFlagReadinessHandler({
  routeGate: getFeatureFlagNestStatus,
  framework: "nest",
  service: featureFlagService,
}));
```

The handler responds `200` with the JSON readiness body when `ready` is true and `503` otherwise. Provider/runtime errors are captured as `status: "ERROR"` with a sanitized, truncated error message (URL credentials and `token=`/`secret=`-style parameters redacted), never thrown. Readiness is ready only when provider status is `READY`, any supplied route-gate status is installed/ready, and any supplied service status is `READY`.

## Audit trail

`FeatureFlagService.create/update/delete`:

- populate `createdBy`/`updatedBy` from the operation context when present (`user` id/string, `UUID`, principal/actor);
- record a `FeatureFlagAudit` entry with `flagKey`, `action`, `actor`, `enabled`, `previous`/`next` snapshots, sanitized `changes`, `source`, and `createdAt`;
- persist to the `FeatureFlagAudit` repository when available (best-effort, errors logged via the service logger) and keep a bounded in-memory trail (`listAuditTrail(flagKey?)`) for diagnostics and tests.

Audit redacts sensitive keys (`secret`, `password`, `token`, `authorization`, `apiKey`, `credential`, `privateKey`, `session`, `cookie`) in metadata/config snapshots. Never store request context or PII in flag metadata.
