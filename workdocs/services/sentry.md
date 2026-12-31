# Sentry integration

`@decaf-ts/integrations/sentry` bridges Decaf's normalized `LogRecord` pipeline
and optional request/persistence seams to Sentry, and the separate
`@decaf-ts/integrations/sentry/angular` entry point adds Angular error handling
and navigation metadata enrichment. The integration is additive: the package
root barrel (`@decaf-ts/integrations`) stays Sentry-free, the optional Sentry
peers are loaded lazily only when needed, and `Sentry.init` (DSN, release,
environment, sampling, `beforeSend`) remains owned by the application.

Published subpaths:

| Subpath | Contents |
| --- | --- |
| `@decaf-ts/integrations/sentry` | `SentryLogger`, `SentryFactory`, record-aware `SentryTransport`, `installSentry*`, runtime shim, mapper, sanitizer, `installSentryExtensions`, `SentryPersistenceObserver` |
| `@decaf-ts/integrations/sentry/nest` | Optional `SentryRequestInstrumentation` (`DecafRequestHandler` seam) — breadcrumbs/tags only, no default capture |
| `@decaf-ts/integrations/sentry/http` | Optional Express middleware (`sentryHttpMiddleware` and aliases) — breadcrumbs/tags and response status only, no capture |
| `@decaf-ts/integrations/sentry/angular` | Optional Angular entry point: `provideDecafSentryAngular`, `DecafSentryAngularModule`, `DecafSentryErrorHandler`, `SentryNavigationInstrumentation`, `DECAF_SENTRY_ANGULAR_CONFIG`, `installSentryAngularExtensions`, lazy Angular Sentry runtime shim |

## Requirements and packaging

- **Runtime:** Node `>=22.12` for `@sentry/node@11.30.0`.
- **Optional peers:** install `@sentry/node ^11.30.0` in applications that emit
  to Sentry. Importing `@decaf-ts/integrations` or
  `@decaf-ts/integrations/sentry` without the peer installed does not throw and
  does not load `@sentry/node`.
- **Angular peers:** applications importing `./sentry/angular` need Angular 21
  (`@angular/core ^21.2.0`, `@angular/router ^21.2.0`, declared as optional
  peers); `@sentry/angular ^11.30.0` and `@sentry/browser ^11.30.0` are
  optional and loaded lazily. The Angular entry point never statically imports
  `@sentry/*` or `@decaf-ts/for-angular`.
- **Lazy core shim:** `runtime.ts` dynamically imports `@sentry/node` on first
  use (guarded with `webpackIgnore`) and normalizes its namespace or `default`
  export. Operations issued before the runtime is available are queued (bounded
  to the latest 500) and replayed once a runtime is injected or loaded. Missing
  peers, interop mismatches, and import failures degrade to a no-op.
- **Lazy Angular shim:** `src/sentry/angular/runtime.ts` dynamically imports
  `@sentry/angular` and `@sentry/browser` on first use (guarded with
  `webpackIgnore`), merges the browser and Angular namespaces, queues operations
  (bounded to the latest 100), and retries a failed import after 1 second.
  Missing Sentry Angular/browser peers degrade to a no-op. An explicit runtime
  can be supplied through `options.runtime` or `setSentryAngularRuntime`.
- **Import side effects:** importing `./sentry` automatically calls
  `installSentryExtensions()` to register the `@transactional` Decoration
  extension; importing `./sentry/angular` additionally calls the idempotent
  `installSentryAngularExtensions()` to register the Angular route-decorator
  extensions. Both entry points and `sentry/transactional` are declared in
  `package.json#sideEffects`.
- **Core/consumer changes:** the integration requires no changes to
  `@decaf-ts/core`, `db-decorators`, `for-http`, or `for-nest`. The
  `for-angular` route decorators (`@uiroutes`/`@uipage`) were converted to the
  decoration API in this delivery; the Sentry integration itself imports no
  `for-angular`, and the Angular entry extends the updated
  `@uiroutes`/`@uipage`/`@uiguard` route metadata at import time.

## Quick start

App-owned `Sentry.init` runs first (or before the first captured event):

```ts
import * as Sentry from "@sentry/node";
import { Logging } from "@decaf-ts/logging";
import {
  installSentry,
  SentryFactory,
} from "@decaf-ts/integrations/sentry";

Sentry.init({ dsn: process.env.SENTRY_DSN });

// Choose exactly one install mode per process:
installSentry({ mode: "factory" }); // factory mode installs SentryFactory
// or installSentry({ mode: "transport" }); // transport mode appends SentryTransport

const log = Logging.for("orders");
log.info("order created", { orderId: 42 });
log.error(new Error("payment failed"), { orderId: 42 });
```

`installSentry` is idempotent and single-mode per process:

- `mode: "factory"` calls `Logging.setFactory(SentryFactory)`.
- `mode: "transport"` appends one record-aware `SentryTransport` to the
  specified logger target (`options.logger`, preserving `options.transports`)
  or to the global logging config.
- If `mode` is omitted, supplying `options.transport` selects `transport`;
  otherwise `factory` is used. It never installs both modes automatically.
- A repeat call returns `{ mode, alreadyInstalled: true, transport? }` without
  registering a second sink.

Convenience and test helpers:

- `installSentryLogger(options)` — forces `factory` mode.
- `installSentryTransport(options)` — forces `transport` mode.
- `getSentryInstallation()` — returns the active installation or `undefined`.
- `resetSentryInstallation()` — restores the previous factory (a plain
  `MiniLogger` factory) or removes the appended transport.
- `resetSentryState()` — resets installation, options, and injected/loaded
  runtime.

## Record-aware transport and sanitized `Error` egress

`SentryTransport` implements the logging `LogRecordTransport` contract:

- `id` defaults to `"decaf-sentry"` (override with `options.id`).
- `log(record)` processes one normalized `LogRecord`.
- `flush()` and `close()` flush the Sentry runtime (default timeout 2 s).

The transport receives the normalized record — including the live
`record.error` — before any native serialization. The raw `Error` stays on
`LogRecord.error` across decaf logging and record-aware transports in every
supported decaf path:

- direct `SentryLogger` / `SentryFactory`;
- `MiniLogger` with a record-aware `SentryTransport`;
- Pino with a record-aware `SentryTransport` (native Pino destinations still
  receive valid JSON);
- Winston with a record-aware `SentryTransport` (native Winston transports
  still receive their info object).

At Sentry egress, however, the raw secret-bearing `Error` is never forwarded to
`captureException`. Every capture path (`SentryLogger`/`SentryFactory`/
`SentryTransport` through the mapper, runtime and transactional span capture,
and the Angular `DecafSentryErrorHandler`) clones and sanitizes the exception
with `sanitizeSentryException` via `captureSentryException`: the forwarded clone
carries sanitized `name`, `message`, `stack`, and primitive `code`, plus
sanitized enumerable own extra fields (unsafe keys dropped, throwing accessors
replaced with `[Unreadable]`). The original error identity is never sent to
Sentry.

Capture rules:

- **One capture per error log record** in every mode. Logging's shared dedupe
  (by transport identity and `id`) plus the single idempotent installation mean
  repeated registration or repeated `installSentry` calls do not double-capture.
- **Sanitized clone at egress** — every `captureException` call receives a
  detached sanitized `Error` clone produced by `sanitizeSentryException`
  (including explicitly reconstructed serialized errors); the app-owned
  `beforeSend` policy hook remains available for final filtering.
- **No capture** for `info`, `warn`, or action records; those emit Sentry logs
  and/or breadcrumbs only.
- **Never fabricate** a synthetic `Error` from formatted message text.

### Serialized fallback (reconstruct-only)

Native serialized Sentry paths — Sentry's `pinoIntegration` or
`createSentryWinstonTransport`, or a raw JSON destination — cannot carry the
live `Error` instance across serialization. These native Sentry bridges must
**not** be enabled alongside the decaf Sentry sink.

When a serialized record reaches the mapper without a live `Error`, an `Error`
is reconstructed only when all three non-empty string fields `name`, `message`,
and `stack` are present in the record (searched via `meta.err`/`meta.error`,
`record.err`/`record.error`, the record itself, or `errorName` +
`errorMessage`/`message` + `stack`). The reconstructed error carries sanitized
name/message/stack, copies `errorCode` to `code`, is tagged with
`decaf.reconstructed: true`, and is likewise cloned/sanitized at Sentry egress.
If those fields are incomplete, no exception is
captured; `decaf.error_name`, `decaf.error_code`, and `decaf.stack` attributes
are still included on the log line.

## Level and attribute mapping (A5.4)

| decaf level | Sentry logger | Exception capture |
| --- | --- | --- |
| `fatal` | `fatal` | `captureException` when an `Error` is present |
| `critical` | `error` | `captureException` when an `Error` is present |
| `error` | `error` | `captureException` when an `Error` is present |
| `warn` | `warn` | — |
| `info` | `info` | — |
| `verbose` | `debug` (attr `decaf.level=verbose`) | — |
| `debug` | `debug` | — |
| `trace` | `trace` | — |
| `silly` | `trace` (attr `decaf.level=silly`) | — |
| `benchmark` | `debug` (attr `decaf.level=benchmark`) | — |
| action (`record.action`) | `info` log + `decaf.action` breadcrumb | — |

`critical` maps to Sentry `error` (capture enabled). Unknown levels fall back to
Sentry `info` with capture disabled. The original decaf label is always present
as `decaf.level`.

Action records bypass level gating in logging and map to an `info` Sentry log
plus (unless `breadcrumbs: false`) a breadcrumb with category `decaf.action`,
carrying `decaf.action` and `decaf.action_code` along with the sanitized action
metadata attributes. Actions are never treated as exceptions.

Attributes include:

- Logging: `decaf.level`, `decaf.context` (joined context segments, default
  separator `.`), `decaf.correlation_id`, `decaf.error_code`,
  `decaf.error_name`, `decaf.stack` (only without a live `Error`),
  `decaf.action`, `decaf.action_code`, `decaf.user`, `decaf.tenant`,
  `decaf.app`, `decaf.reconstructed`.
- Named context/auth values: `decaf.user`, `decaf.organization`,
  `decaf.tenant`, `decaf.roles`, `decaf.namespaces`, `decaf.verified`,
  `decaf.operation`, `decaf.correlation_id` (only those explicitly read from a
  Decaf context; raw contexts, headers, tokens, and JWTs are never copied).
- Transaction spans: `decaf.object`, `decaf.method`, `decaf.model`,
  `decaf.transaction_lock`, `decaf.transaction.outcome`, plus named
  `decaf.user`/`decaf.organization`/`decaf.tenant`/`decaf.operation`/
  `decaf.correlation_id` when bound.
- Request instrumentation: `decaf.request.uuid`, `decaf.request.method`,
  `decaf.request.path`, `decaf.request.operation`, `decaf.response.status`,
  and the named context/auth keys above.
- Persistence observer: `decaf.model`, `decaf.operation`, `decaf.id`, and the
  named context/auth keys above.
- Angular navigation enrichment: `decaf.route.name`, `decaf.route.path`,
  `decaf.route.model`, `decaf.route.operation`, `decaf.route.guard` (scope tags
  and active span attributes) plus the `decaf.route` scope context; only route
  metadata values are read, never headers, tokens, or storage. Enrichment
  prefers declared route patterns, templates concrete dynamic URL path segments
  as `:param`, and sanitizes route metadata, tags, context, span attributes, and
  the breadcrumb message/data with `sanitizeSentryString`.

**`correlationId` is ON HOLD.** `decaf.correlation_id` is emitted only when the
record or named context actually carries a `correlationId`. Do not rely on a
uniform correlation id across contexts, child contexts, boot/shutdown, task
workers, or direct repository/adapter logs; it is not guaranteed uniform at the
current core/logging baseline.

## Sanitizer and redaction

Logging redacts messages and structured metadata at the source with the
`RedactingFilter` (default replacement `[REDACTED]`, configurable through
`LoggingConfig.redaction`). The Sentry sanitizer is **last-mile
defense-in-depth** on egress:

- Respects the logging `[REDACTED]` marker and the configured replacement; it
  never un-redacts a preserved marker.
- Strips reserved envelope keys (`RESERVED_LOG_META_KEYS`) plus `__proto__`,
  `toJSON`, `constructor`, and `prototype` at the root of attribute objects.
- Redacts sensitive keys normalized case-insensitively without separators
  (exact match, plus prefix/suffix match for configured keys of length >= 4) and
  applies configurable regex patterns to strings, metadata, error messages, and
  stacks. Default keys and patterns maintain `@decaf-ts/logging` parity (SAA-6219)
  with `DefaultRedactionKeys`/`DefaultRedactionPatterns`, including `pass`,
  `pwd`, `jwt`, `session`, `sessionId`, and `idToken`, and the JWT-shape
  (`eyJ...` three-segment) pattern.
- Clones and sanitizes thrown `Error` values at egress via
  `sanitizeSentryException` (sanitized `name`/`message`/`stack`, primitive
  `code`, sanitized enumerable own extras), so the raw secret-bearing `Error`
  identity is never forwarded to Sentry.
- Handles cyclic objects (`[Circular]`), depth limits (`[MaxDepth]`, default
  12), binary values (`[Binary]`), unreadable/throwing getters (`[Unreadable]`),
  `Error` objects, dates, regexps, maps, and sets; never throws.
- Configurable via `options.replacement` or
  `options.redaction`/`options.sanitizer` (`replacement`, `keys`, `patterns`,
  `maxDepth`, `preservedRedactions`). Precedence for the replacement marker is
  sanitizer/redaction `replacement` → `options.replacement` → logging
  `config.redaction.replacement` → `[REDACTED]`.

App-owned `Sentry.beforeSend`/`beforeSendLog` remain available for final policy.

## Transactional spans (`@transactional`)

Importing `@decaf-ts/integrations/sentry` automatically registers an idempotent
`Decoration.for(TransactionalKeys.TRANSACTIONAL).extend(...)` extension. It can
also be called explicitly:

```ts
import { installSentryExtensions } from "@decaf-ts/integrations/sentry";

installSentryExtensions({ captureExceptions: true });
```

- `installSentryExtensions(options?)` returns `true` the first time it
  installs, `false` when already installed. Later calls only merge options.
- Each wrapped transactional method starts a span named
  `<objectName>.<methodName>` (default `objectName` `decaf`) with
  `op: "db.transaction"` and attributes from the method name, owner/model, and
  the named values on a Decaf context argument.
- On success it sets `decaf.transaction.outcome=commit` and status code `1`; on
  throw/rejection it sets `decaf.transaction.outcome=error`, status code `2`
  with the sanitized error message, ends the span, and rethrows the original
  error. When `captureExceptions: true`, it also captures the thrown value.
- When no runtime is available or `enabled === false`, the original method runs
  unchanged.
- **Limitation:** non-transactional CRUD durations are not instrumented. There
  are no new core/db-decorators hooks; the only timing seam remains
  `@transactional`.

## Persistence observer (optional breadcrumbs)

`SentryPersistenceObserver` registers through the existing
`Repository.observe`/`ModelService.observe` seam and adds post-write breadcrumbs
only:

```ts
import { Repository } from "@decaf-ts/core";
import {
  registerSentryPersistenceObserver,
  createSentryPersistenceObserver,
} from "@decaf-ts/integrations/sentry";

const observer = createSentryPersistenceObserver({ category: "orders" });
const stop = registerSentryPersistenceObserver(Repository.forModel(Invoice), observer);
// later: stop();
```

- Breadcrumb category defaults to `crud`; message is `<operation> <table>`;
  data contains `decaf.model`, `decaf.operation`, `decaf.id`, and only named
  context attributes (no raw context/JWT).
- Never starts spans or captures exceptions; respects `enabled: false` and
  `breadcrumbs: false`.
- Does not provide timed CRUD spans; see the transactional limitation above.

## Nest request instrumentation (`./sentry/nest`)

`SentryRequestInstrumentation` (aliases `SentryRequestHandler`,
`SentryNestRequestHandler`; factory `createSentryRequestHandler`) fits the
existing `DecafRequestHandler` shape (`handle(context, req, res?)`):

```ts
import { SentryRequestInstrumentation } from "@decaf-ts/integrations/sentry/nest";

const sentryRequests = new SentryRequestInstrumentation({
  setTags: true,
  addBreadcrumb: true,
});
// register through for-nest's existing DecafCoreModule handlers/interceptor seam
```

- Adds `decaf.request.*` and named auth/context tags plus one `http`
  breadcrumb; never captures exceptions by default — server capture remains
  with `DecafExceptionFilter`/the logger.
- Reads only named auth/context keys (`user`, `organization`, `roles`,
  `namespaces`, `verified`, `operation`, `correlationId`); never copies raw
  context, headers, tokens, or JWTs.
- Disabled when `enabled: false`; swallows errors; requires no `for-nest` or
  `for-http` source changes.

## Express middleware (`./sentry/http`)

`sentryHttpMiddleware` (aliases `createSentryHttpMiddleware`,
`sentryExpressMiddleware`, `createSentryExpressMiddleware`, and the default
export) is optional Express-compatible middleware:

```ts
import express from "express";
import { sentryHttpMiddleware } from "@decaf-ts/integrations/sentry/http";

const app = express();
app.use(sentryHttpMiddleware({ setTags: true, addBreadcrumb: true }));
```

- Instruments each response object once (`WeakSet`), adds request tags and an
  `http` breadcrumb, then on the `finish` event records `decaf.response.status`
  as tags plus a response breadcrumb (`error` >= 500, `warning` >= 400,
  otherwise `info`).
- Never captures exceptions; always calls `next()` in a `finally` block, even
  when instrumentation throws.
- Resolves the context from `options.getContext(req, res)` or from
  `req.decafContext`/`req.requestContext`/`req.context`; reads only named keys.

## Angular integration (`./sentry/angular`)

`@decaf-ts/integrations/sentry/angular` is the separate Angular entry point. It
is never imported by the Node `./sentry`, `./sentry/nest`, or `./sentry/http`
entries, and it adds no Sentry dependency to `@decaf-ts/for-angular`. Angular
applications import this entry point and register one provider or module call:

```ts
import * as Sentry from "@sentry/angular";
import { provideDecafSentryAngular } from "@decaf-ts/integrations/sentry/angular";

Sentry.init({
  dsn: import.meta.env.NG_APP_SENTRY_DSN,
  integrations: [Sentry.browserTracingIntegration()],
});

bootstrapApplication(AppComponent, {
  providers: [
    provideDecafSentryAngular(), // or DecafSentryAngularModule.forRoot() in NgModule apps
    // keep your existing route providers unchanged
  ],
});
```

Import the Angular entry point before route classes are decorated (for example,
at the top of the bootstrap or routes module) so the Decoration extensions run
when `@uiroutes`/`@uipage`/`@uiguard` are applied.

- **`provideDecafSentryAngular(options?)`** returns Angular `EnvironmentProviders`
  that provide `DECAF_SENTRY_ANGULAR_CONFIG` (`options ?? {}`),
  `ErrorHandler` -> `DecafSentryErrorHandler`, and an app initializer that
  starts `SentryNavigationInstrumentation` and lazily resolves/instantiates
  Sentry's `TraceService` once per injector.
  **`DecafSentryAngularModule.forRoot(options?)`** is the thin `@NgModule`
  wrapper around the same providers. `DecafSentryAngularOptions` extends
  `SentryOptions` and adds an optional explicit `runtime`.
- **`DecafSentryErrorHandler`** implements Angular `ErrorHandler`; when a
  runtime is available (explicit `options.runtime` or the lazy shim) it
  sanitizes the capture context via `sanitizeSentryAttributes` and captures a
  sanitized exception clone via
  `captureSentryException`/`sanitizeSentryException` (`name`, `message`, `stack`,
  primitive `code`, and sanitized enumerable own extras); the raw `error` is
  never forwarded to `captureException`. It never throws, and with absent Sentry
  peers or `enabled: false` it is a no-op.
- **`SentryNavigationInstrumentation`** subscribes to `Router.events`
  `NavigationEnd` and enriches the current Sentry scope/active span with the
  deepest route snapshot, `snapshot.data.route`/`modelName`/`model`/`operation`,
  and matching `@uiroutes`/`@uipage`/`@uiguard` metadata. Route enrichment
  prefers declared route patterns (field `path`, local route path, data route)
  and templates concrete dynamic URL path segments as `:param`. It sets tags
  `decaf.route.name`, `decaf.route.path`, `decaf.route.model`,
  `decaf.route.operation`, `decaf.route.guard` (comma-joined guard keys/slots),
  context `decaf.route` (`routeName`, `path`, `model`, `operation`, `guardKeys`,
  `guardSlots`), and a breadcrumb with category `navigation`, message
  `decaf.route <path>`, and the same data; route metadata values, tags, context,
  active-span attributes, and the breadcrumb message/data are sanitized through
  `sanitizeSentryString`. It does **not** start a second navigation
  transaction/span and does **not** capture navigation errors
  (`DecafSentryErrorHandler` owns error capture). It starts once and unsubscribes
  on `DestroyRef`/`ngOnDestroy`.
- **Import-time Decoration extensions (`installSentryAngularExtensions()`)**:
  importing `./sentry/angular` calls `installSentryExtensions()` and then the
  idempotent `installSentryAngularExtensions()`. The extensions run after the
  base decorators, preserve the base metadata, register the route class for
  navigation matching, and write additive metadata under `ui.sentry.uiroutes`
  (class) and `ui.sentry.properties.<prop>.uipage` / `.uiguard` (property).
  Slot decorators delegate to `@uiguard`, so they are covered through the guard
  extension. Explicit calls return `true` the first time and `false` afterwards
  (`isSentryAngularExtensionsInstalled()` reports the state).
- **Opt-out:** set `enabled: false` in the options passed to
  `provideDecafSentryAngular`/`forRoot` (or call
  `setDecafSentryAngularEnabled(false)` before decoration) to disable
  extensions, error capture, and navigation instrumentation without loading
  `@sentry/*`. Per-route opt-out uses `sentry: false` or `instrument: false` in
  the `@uiroutes`/`@uipage`/`@uiguard` config, or in Angular route
  `data.sentry` / `data.instrument`; opted-out routes receive no additive Sentry
  metadata and are skipped during navigation enrichment. Core Sentry
  `enabled: false` also disables the Angular entry.
- **Peers and isolation:** `@angular/core` and `@angular/router` (`^21.2.0`) are
  required by Angular applications that import this entry point (declared as
  optional peers so Node consumers do not install them).
  `@sentry/angular` and `@sentry/browser` (`^11.30.0`) are optional and loaded
  lazily by `angular/runtime.ts` (queued operations bounded to the latest 100,
  1 s retry after a failed import, no throw when absent). The Node `./sentry`
  entry stays Angular-free, and the Angular entry never imports
  `@decaf-ts/for-angular`.
- **Runtime injection for tests:** use `setSentryAngularRuntime(runtime)` /
  `resetSentryAngularRuntime()` (or `options.runtime`),
  `resetDecafSentryAngularState()` (options, runtime, route registry, and trace
  state), and `startSentryAngularTrace(injector, options?)` /
  `resetSentryAngularTraceState()` for lazy `TraceService` management.

## Mock runtime injection and tests

Use `setSentryRuntime(runtime)` to inject a mock/real Sentry runtime without
installing `@sentry/node` or touching the network; queued operations replay as
soon as the runtime is set. `resetSentryRuntime()` clears injected/loaded
runtimes and pending operations. `resetSentryState()` resets installation,
options, and runtime together.

```ts
import {
  resetSentryState,
  setSentryRuntime,
} from "@decaf-ts/integrations/sentry";

const captured: unknown[] = [];
setSentryRuntime({
  captureException: (error) => captured.push(error),
  logger: { error: () => {} },
});
// ... exercise logger/transport/extensions ...
resetSentryState();
```

## FAQ and known issues

- **Which mode should I install?** One mode per process. Use `factory` when the
  application configures logging through `Logging.setFactory`, or `transport`
  when it wants the Sentry sink appended to existing global or per-logger
  transports. Calling `installSentry` again is idempotent and will not add the
  other mode.
- **Why is my error an instance of `Error` with `decaf.reconstructed = true`?**
  The record arrived through a serialized path (for example a raw JSON
  destination or native Sentry pino/winston bridge) without a live `Error`. The
  mapper reconstructed it only because complete `name`/`message`/`stack` fields
  were present. Prefer a record-aware `SentryTransport` to preserve the real
  instance on `LogRecord.error` (the exception is still cloned and sanitized at
  Sentry egress).
- **Can I enable Sentry's `pinoIntegration` or `createSentryWinstonTransport`
  with this integration?** No. Those are native Sentry capture paths and must
  not be combined with the decaf Sentry sink; use one path.
- **Why are CRUD calls not producing spans?** Only `@transactional` methods get
  spans via the Decoration extension. Non-transactional CRUD durations remain a
  documented limitation; the persistence observer emits post-write breadcrumbs
  only.
- **Why is `decaf.correlation_id` missing on some logs?** `correlationId` is
  not guaranteed uniform across contexts, child contexts, task workers, or
  direct repository logs (ON HOLD). It is emitted only when the record or named
  context actually carries one.
- **Does importing the package require `@sentry/node`?** No. The root barrel is
  Sentry-free and `./sentry` loads the optional peer lazily on first use. The
  separate `./sentry/angular` entry point requires `@angular/core` and
  `@angular/router` (`^21.2.0`) and lazily loads `@sentry/angular` /
  `@sentry/browser` (`^11.30.0`).
- **How do I enable Sentry in Angular?** Import
  `@decaf-ts/integrations/sentry/angular` before decorating route classes, keep
  `Sentry.init` app-owned with `browserTracingIntegration()`, and register
  `provideDecafSentryAngular()` or `DecafSentryAngularModule.forRoot()`. The
  entry point adds `DecafSentryErrorHandler`, navigation enrichment, and route
  decorator extensions; it does not start a second navigation span or capture
  navigation errors itself. See
  [Angular integration](#angular-integration-sentryangular).
- **Which APIs are not available?** No uniform correlation-id guarantee and no
  React Router/Vue router enrichment. Sentry spans for `@transactional` and
  HTTP request breadth exist, but persistence-observer/request-instrumentation
  are breadcrumb/tag-only; there is no automatic module-load `Sentry.init`, no
  Nest `ExceptionFilter` replacement, and no browser-only SDK bundle entry.
