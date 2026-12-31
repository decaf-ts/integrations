# Decaf Integrations

`@decaf-ts/integrations` centralizes reusable helpers for Keycloak, Kibana, Nest-style auth, and org-based authorization scaffolding.

## Exports

Published subpaths in `package.json` (every `src/**/index.ts` barrel is exported):

- `@decaf-ts/integrations` (root: shared `utils`/`timeout`, plus `namespaces`, `feature-flags`, `process`, `fs`, `jobs`, `pty`, `sandbox`, `mcp`, `lsp`, `web`, `secrets/credentials`, `knowledge`)
- Platform/services: `keycloak` (+ `keycloak/services`), `kibana` (+ `kibana/builders`, `kibana/services`), `nest`, `nest/pino`, `namespaces` (+ `namespaces/models`, `namespaces/rls`, `namespaces/services`), `feature-flags` (+ `feature-flags/readers`, `feature-flags/nest`, `feature-flags/express`, `feature-flags/invalidation`), `loader`, `docker`, `redis`, `erpnext` (+ `erpnext/models`, `erpnext/payments`, `erpnext/services`), `shared/http`, `sftp` (+ `sftp/core`, `sftp/aws`, `sftp/ssh2`), `calendar` (+ `calendar/google-calendar`), `jobs`, `process`, `pty`, `sandbox`, `mcp`, `lsp`
- Communication: `comms` (+ `email`, `gmail`, `slack`, `teams`, `telegram`, `discord`, `whatsapp`, `outlook`, `imap`)
- DevOps: `devops` (+ `github`, `gitlab`, `totp`, `ssh`, `git`)
- IO: `io` (+ `airtable`, `google-sheets`, `graphql`, `spreadsheet`, `microsoft-excel`, `confluence`, `jira`, `google-docs`, `microsoft-sharepoint`)
- Filesystem: `fs` (+ `fs/patch`, `fs/search`)
- Storage & secrets: `blob` (+ `blob/core`, `blob/s3`, `blob/azure`, `blob/gcp`, `blob/local`, `blob/memory`), `secrets` (+ `secrets/core`, `secrets/credentials`, `secrets/fs`, `secrets/model`, `secrets/aws`, `secrets/azure`, `secrets/gcp`, `secrets/onepassword` — historical alias `oneppassword` — `secrets/vault`, `secrets/kubernetes`)
- Plugins: `plugins` (+ `kibana`, `superset`, `sdk` (+ `sdk/kinds`, `sdk/shared`, `sdk/testing`), `cli`)
- Observability: `sentry` (+ `sentry/nest`, `sentry/http`, `sentry/angular`) — optional Sentry integration for structured logging, transactional spans, persistence/request breadcrumbs, Express/Nest middleware, and Angular error handling/navigation enrichment; see [Sentry integration](./workdocs/services/sentry.md)
- Other: `browser`, `cache`, `web` (+ `web/providers`), `a2a`, `knowledge`, `compression`, `triggers` (+ `file`, `ical`, `rss`), `user-requests`

> `ModelSecretService` and `FsSecretService` are re-exported by `./secrets` and
> are also published as their own subpaths (`./secrets/model`, `./secrets/fs`,
> alongside `./secrets/core` and `./secrets/credentials`). `SmtpClient` is
> exported by `comms/email`; there is no `./smtp` export. There is no IPFS blob
> backend in the current module.

## Included Modules

- Keycloak provisioning helpers for realms, users, roles, identity providers, and client-scoped role wiring.
- Kibana provisioning helpers for spaces, data views, dashboards, and realm-specific access control, including a fluent `KibanaIndexBuilder` (Builder Pattern) for constructing index pattern configurations with exact match, prefix/glob, and logger-generated matching modes.
- Nest-style JWT helpers for extracting Keycloak roles, namespace scopes, and user context from access tokens, plus the `namespace(...)` model decorator for auth-scoped metadata.
- `@decaf-ts/integrations/nest/pino` exposes `NestLoggerAdapter` and `toNestLoggerService`, which adapt a decaf `Logger` to the Nest `LoggerService` contract so `for-nest`'s `NestBootstraper.enableLogger()` can opt back into decaf logging without a second backend.
- Org-based authorization scaffolds for tenants, org units, principals, roles, permissions, grants, effective permissions, storage bindings, and authorization payload filters. Services are split per aggregate under `src/namespaces/services/` and published via `./namespaces` or the dedicated `./namespaces/models`, `./namespaces/rls`, and `./namespaces/services` subpaths; the legacy `org-based-authorization-system.services` module is a deprecated compatibility re-export shim.
- Feature-flag models, readers, services, decorators, and environment helpers, including the engine-capability-derived `EngineCapabilityFeatureFlagService` (see [Feature flags](#feature-flags)).
- Dynamic object-loading helpers for models, adapters, repositories, services, controllers, environment objects, and Angular components.
- Redis (and Redis-compatible, e.g. DragonflyDB) persistence adapter: `RedisAdapter`, query statement/paginator, pub/sub event dispatch, and a `RedisContextLock` backing `@transactional()`.
- ERPNext v15 persistence adapter: `ERPNextAdapter` over the Frappe REST resource API, seed doctype models (e.g. `ERPNextCustomer`), `ERPNextRepository` via `Repository.forModel(...)`, model services, and config-injectable recurring-capable payment providers (Stripe, SIBS+MBWAY, GoCardless, Bizum) — see [ERPNext adapter](#erpnext-adapter).
- SFTP client helpers for list/download/delete over an SSH connection (used by the `core.devops.ftp` graph node).
- Filesystem search (`./fs/search`): `RipgrepSearch`/`createRipgrepSearch` glob and grep backed by ripgrep, with no vendored executable and no host `PATH` fallback — the pinned release is downloaded on demand, SHA-256 verified, and cached; see [Filesystem search and ripgrep binary](#filesystem-search-and-ripgrep-binary).
- Generic plugin authoring SDK (`./plugins/sdk`: decorator-scanning `definePlugin`/`defineBundle`, contribution models/catalog, in-memory test utilities, and `BundledSkillProvider`) and the v2 plugin scaffolder (`./plugins/cli`: `planScaffold`/`scaffoldPlugin`/`runCli`, pinned GitHub template with SHA-256 integrity, cache, and offline embedded fallback) — the `create-decaf-plugin`/`decaf-plugin` bins ship here; the former root `create-decaf-plugin` package is retired. See [Plugin authoring SDK and scaffolder](#plugin-authoring-sdk-and-scaffolder).
- BI dashboard embed plugins (Kibana + Superset) with a shared DOM-free `DashboardEmbedPlugin` contract. The Kibana plugin is generated source + installer; the Superset plugin is a patch-and-build strategy that modifies Superset's internal embedded frontend and SDK source. Both expose the exact same API and are org-agnostic (no space switching).
- Namespaced credential management: `Credential` model + `CredentialService` storing secret values encrypted at rest via the model-backed `ModelSecretService`, plus the namespace RLS template/bootstrap (`RlsBootstrapService`, `runAsPrincipal`) — see [Credentials and namespace RLS](#credentials-and-namespace-rls).
- Filesystem-backed `FsSecretService` (encrypted `decaf.fs-secret.v1` envelopes, never enumerable) with `InfraCredentialBootstrap.ensure()` for infrastructure credentials — see [Credentials and namespace RLS](#credentials-and-namespace-rls).
- Plain undecorated service classes for every comms/devops/io/blob/secret/HTTP service: construct them directly and boot with an explicit `await instance.boot(config)`, or — on the graph-node path — boot Environment-hermetically with `bootWithoutEnvironment(service, config)` — see [Constructing and booting services](#constructing-and-booting-services).
- Optional Sentry observability (`./sentry`, `./sentry/nest`, `./sentry/http`, `./sentry/angular`): record-aware `SentryLogger`/`SentryFactory`/`SentryTransport` with one capture per error record and sanitized `Error` egress (the live `Error` identity is preserved on `LogRecord.error` and cloned/sanitized at Sentry egress), A5.4 level mapping, egress sanitizer, `@transactional` span extension, optional persistence observer, Nest/Express request middleware (breadcrumbs/tags only, no default capture), and a separate Angular entry point with providers/ErrorHandler, navigation route enrichment, and import-time route decorator extensions (Angular `@angular/core`/`@angular/router` required for that entry; Sentry peers optional and lazy) — see [Sentry integration](./workdocs/services/sentry.md).

## Sentry observability

`@decaf-ts/integrations/sentry` is an optional, app-owned Sentry integration. The root barrel stays Sentry-free, `@sentry/node ^11.30.0` is an optional peer loaded lazily, and `Sentry.init` remains the application's responsibility. Install exactly one sink mode per process:

```ts
import * as Sentry from "@sentry/node";
import { installSentry } from "@decaf-ts/integrations/sentry";

Sentry.init({ dsn: process.env.SENTRY_DSN });
installSentry({ mode: "factory" }); // or { mode: "transport" }
```

The record-aware sink keeps the live `Error` on `LogRecord.error` and clones/sanitizes it at Sentry egress (`sanitizeSentryException`) for one `captureException` per error record, emits log/breadcrumb entries for lower levels and actions, maps levels per A5.4 (`fatal`/`critical`/`error` capture; unknown levels fall back to Sentry `info` without capture), sanitizes last-mile egress, and adds optional `@transactional` spans plus persistence/request/Nest/Express breadcrumbs and named tags. Native Sentry pino/winston bridges must not be combined with the decaf sink. `decaf.correlation_id` is emitted only when the record or named context supplies one and is not guaranteed uniform across contexts/workers (ON HOLD). See [Sentry integration](./workdocs/services/sentry.md) for options, sanitizer rules, middleware, Angular setup, mocks, and limitations.

Egress redaction defaults keep exact parity with `@decaf-ts/logging`: the `[REDACTED]` replacement and preserved markers, the shared sensitive-key set (including `pass`, `pwd`, `jwt`, `session`, `sessionId`, `idToken`) and sensitive patterns (including the JWT-shape `eyJ...` three-segment rule), reserved/unsafe key stripping, and depth-bounded traversal (default 12). Override `replacement`, `keys`, `patterns`, `maxDepth`, and `preservedRedactions` through `options.redaction`/`options.sanitizer`; every egress path captures the `sanitizeSentryException` clone, never the raw `Error`.

Angular applications use the separate `./sentry/angular` entry point (never pulled in by the Node entries): import it before route classes are decorated, keep `Sentry.init` app-owned, and register `provideDecafSentryAngular()` or `DecafSentryAngularModule.forRoot()`:

```ts
import { bootstrapApplication } from "@angular/platform-browser";
import * as Sentry from "@sentry/angular";
import { provideDecafSentryAngular } from "@decaf-ts/integrations/sentry/angular";

Sentry.init({
  dsn: "...",
  integrations: [Sentry.browserTracingIntegration()],
});
bootstrapApplication(AppComponent, {
  providers: [provideDecafSentryAngular()],
});
```

The Angular entry adds `DecafSentryErrorHandler` (sanitizes the exception via `sanitizeSentryException`/`captureSentryException` before `captureException`; the raw `Error` is never forwarded), `SentryNavigationInstrumentation` (`decaf.route.*` scope tags/active-span attributes, `decaf.route` context, and `navigation` breadcrumbs; prefers declared route patterns, templates dynamic URL path segments as `:param`, and sanitizes route metadata/tags/context/span attributes/breadcrumb message+data with `sanitizeSentryString`; no second navigation span and no navigation error capture), and import-time Decoration extensions on `@uiroutes`/`@uipage`/`@uiguard` that preserve base metadata and add `ui.sentry.*` metadata. Global opt-out is `enabled: false` in the provider options (or `setDecafSentryAngularEnabled(false)` before decoration); per-route opt-out is `sentry: false`/`instrument: false` on the decorator config or route data. `@angular/core` and `@angular/router` (`^21.2.0`) are required by apps importing this entry while `@sentry/angular` and `@sentry/browser` (`^11.30.0`) are optional and loaded lazily; the entry never imports `@decaf-ts/for-angular`.

## Plugin authoring SDK and scaffolder

`@decaf-ts/integrations` owns the generic, host-agnostic authoring surface for Decaf plugins, next to the existing `./plugins` backend contract:

- **`@decaf-ts/integrations/plugins/sdk`** re-exports the standalone plugin API from `@decaf-ts/ui-decorators/plugin` and adds decorator-scanning `definePlugin`/`defineBundle`/`registerContributions`, contribution models and catalog helpers, in-memory test utilities, and `BundledSkillProvider`/`createBundledSkillProvider`. Runtime imports are limited to `@decaf-ts/ui-decorators/plugin`; the `./backend` contract is type-only, so this subpath does not pull in a plugin host runtime or the heavier integrations peers.
- **`@decaf-ts/integrations/plugins/cli`** is the v2 plugin scaffolder. It exports `planScaffold`, `scaffoldPlugin`, and `runCli` for programmatic use and installs the `create-decaf-plugin` / `decaf-plugin` bins.

```bash
npx --package @decaf-ts/integrations create-decaf-plugin my-plugin \
  --description "My Decaf plugin"
npx --package @decaf-ts/integrations decaf-plugin @decaf-ts/notes \
  --id notes --offline
```

### Template source and integrity

The CLI renders templates as data, not embedded strings:

- **Default source.** `github:decaf-ts/decaf-plugin-templates#v2.0.0` at path `plugin/v2` (`DEFAULT_TEMPLATE_SOURCE`). `--template-source` accepts a local directory, a `.tar.gz`, or `github:owner/repo#ref`; `--template-path` selects a subdirectory inside a GitHub template repo; `--template-ref` pins a tag or commit sha and defaults to the CLI pin. A `github:` source must be a safe two-segment `owner/repo`; empty, `.`, `..`, dot-leading, and non-`[A-Za-z0-9._-]` segments are rejected.
- **Integrity.** The pinned default and embedded trees are verified against the SHA-256 tree digest in their `integrity.json` (algorithm `sha256`). The resolved ref, repo/path, digest, `pluginApiVersion`, and `sdkRange` are recorded in the generated `.decaf-scaffold.json`. Any other `--template-ref` is outside that manifest and is refused unless you pass its expected `--template-integrity <sha256>`. The CLI resolves the manifest from the embedded template it ships; a programmatic caller that omits `embeddedTemplateRoot` has no pinned manifest and must pass `templateIntegrity` to verify a tree. An integrity mismatch is a hard error, never a silent fallback.
- **Cache.** Fetched and cached trees live under `~/.cache/decaf/plugin-templates/<owner>/<repo>/<ref>`; override the root with `--cache-dir` or `DECAF_PLUGIN_TEMPLATE_CACHE`. A cached tree is reused before a network fetch. Cache path segments are sanitized, and `.`/`..`/dot-leading segments are rejected.
- **Size limits.** Remote downloads are capped at 64 MiB and decompression at 256 MiB by default; both are configurable through the API's `maxDownloadBytes`/`maxUncompressedBytes`.
- **Offline / fallback.** `--offline` uses the cache; when the pinned default ref is not cached, it falls back to the embedded template under `templates/plugin/v2` and records `fallback: true` plus the reason. Network failures for the default ref fall back the same way; a non-default source uses its cache if present, otherwise errors.
- **Safety.** The scaffolder never executes a template while rendering, and it validates the rendered `package.json` against the `decaf.plugin` manifest before writing. This does not make an untrusted template source safe: a hostile template can emit lifecycle scripts in the generated `package.json` that run on a later `npm install`, so only point `--template-source`/`--template-ref` at sources you trust and pin them with `--template-integrity`.
- **Retired root package.** The former root `create-decaf-plugin/` workspace is gone; the `create-decaf-plugin` bin name is preserved by this package.

The embedded template and the pinned GitHub template are content-addressed by the same digest in `integrity.json`, so the same ref produces the same file tree whether it came from the network, the cache, or the embedded fallback.

## Communication, DevOps, and IO services

The graph node families added in SAA-1027 stage 3b construct these service classes directly. Every service extends `HttpApiService` (Axios transport, decaf errors) except `SpreadsheetService`, which is local computation. Consumers construct the service and boot it with an explicit configuration object (`await instance.boot(config)` — see [Constructing and booting services](#constructing-and-booting-services)); the explicit config wins over the matching `CommsEnvironment`/`DevopsEnvironment`/`IoEnvironment` slice, and secrets are read from the environment or supplied by the caller, never embedded in a graph document. Graph-node execution must not inherit these environment slices: node consumers boot through `bootWithoutEnvironment` instead of plain `.boot(config)` — see [Constructing and booting services](#constructing-and-booting-services).

| Export | Service | Config environment | Operations |
| --- | --- | --- | --- |
| `comms/slack` | `SlackService` | `COMMS_SLACK_TOKEN`, `COMMS_SLACK_BASE_URL`, `COMMS_SLACK_TIMEOUT` | post message, list/get conversations, get user |
| `comms/telegram` | `TelegramService` | `COMMS_TELEGRAM_TOKEN`, `COMMS_TELEGRAM_BASE_URL`, `COMMS_TELEGRAM_TIMEOUT` | send message, get metadata, get updates, chat action |
| `comms/teams` | `TeamsService` | `COMMS_TEAMS_TOKEN`, `COMMS_TEAMS_WEBHOOK_URL`, `COMMS_TEAMS_BASE_URL`, `COMMS_TEAMS_TIMEOUT` | webhook post, channel message, list teams/channels |
| `comms/gmail` | `GmailService` | `COMMS_GMAIL_TOKEN`, `COMMS_GMAIL_USER_ID`, `COMMS_GMAIL_BASE_URL`, `COMMS_GMAIL_TIMEOUT` | send, list/get messages, list labels |
| `comms/email` | `EmailService` | `COMMS_EMAIL_*` (provider, host, port, secure, username, password, from, token, graph base URL) | SMTP send, Graph send/list inbox, IMAP list (optional `imapflow`) |
| `devops/github` | `GithubService` | `DEVOPS_GITHUB_*` (token, base URL, owner, repo) | repository, issues, comments, pull requests |
| `devops/gitlab` | `GitlabService` | `DEVOPS_GITLAB_*` (token, base URL, project ID) | project, issues, comments, merge requests |
| `io/jira` | `JiraService` | `IO_JIRA_*` (token, optional Basic-auth username, base URL) | issue CRUD, comments, transitions (`api/2`), JQL search (`POST /rest/api/3/search/jql`) |
| `io/google-sheets` | `GoogleSheetsService` | `IO_GOOGLE_SHEETS_*` (token/api key, base URL) | get/update/append/clear values, create spreadsheet |
| `io/airtable` | `AirtableService` | `IO_AIRTABLE_*` (token, base URL, base ID) | list/get/create/update/delete records |
| `io/graphql` | `GraphqlService` | `IO_GRAPHQL_*` (endpoint, token) | query/mutation request |
| `io/spreadsheet` | `SpreadsheetService` | none (local) | parse/serialize CSV, TSV, and JSON |

`JiraService.search` sends JQL to the Jira v3 `POST /rest/api/3/search/jql` endpoint (the removed `api/2` search is no longer used) with `jql`, `maxResults` (default `50`), optional `fields`, and an opaque `nextPageToken` for paging. The v3 response is normalized for legacy callers to `issues` plus `startAt: 0`, `maxResults`, and `total: issues.length`, with `nextPageToken`/`isLast` passed through unchanged. Issue CRUD, comments, and workflow transitions remain on `api/2`, and Jira v3 `description` values are ADF documents, so callers that need plain text (such as the harness `board.jira` intake) flatten them with the provider's `adfText()` helper.

## Redis adapter

The `./redis` export adds a Redis (and any Redis-compatible server, such as DragonflyDB) persistence adapter. Each model table is stored as a Redis hash (`<prefix>:<table>`, default prefix `decaf:redis`) whose fields are record ids and whose values are serialized records. Decaf's existing `@index()` declarations now create secondary indexes: equality, `IN`, numeric/date ranges, and supported `AND`/`OR` conditions fetch matching candidates rather than transferring and rebuilding the entire table. Primary-key equality and `IN` queries read the requested records directly; unfiltered counts use Redis `HLEN`.

```ts
import { RedisAdapter } from "@decaf-ts/integrations/redis";

const adapter = new RedisAdapter({ url: "redis://localhost:6379", user: "johndoe" });
await adapter.initialize();

const repo = new (adapter.repository<User>())(User, adapter);
await repo.create(new User({ name: "John" }));
```

`RedisConfig` accepts a full `url` connection string (it takes precedence) or the discrete `host`, `port`, `username`, `password`, and `database` fields, plus `prefix` (key namespace, defaults to `decaf:redis`) and `user` (identity stamped on created/updated records).

Declare indexes using the usual Decaf model decorators; mapped column names and the component fields of composite indexes are supported. The repository API stays the same:

```ts
@column("event_id")
@index()
eventId!: string;

// Only matching delivery records are fetched and rebuilt.
await deliveryRepo.select().where(deliveryRepo.attr("eventId").eq(eventId)).execute();
```

Secondary indexes are backfilled lazily on the first supported query. To move that initial cost to startup, call `await adapter.rebuildIndexes(Delivery, Subscription)`. Backfill uses `HSCAN` on a dedicated connection and publishes its indexes atomically under `WATCH`/`MULTI`/`EXEC`. A concurrent write aborts the backfill; the query safely uses the full-table path, and a later query retries. Explicit `rebuildIndexes()` raises `ConflictError` on that contention so callers can retry it during a quiet period.

Records retain their existing storage format. Index data lives under `<prefix>:<table>:__indexes_v1*`, uses additional Redis memory, and is maintained atomically alongside each create/update/delete, including transactional commits. All writers must use the updated adapter before indexed reads are enabled. For a rolling upgrade, initially set `useSecondaryIndexes: false`, upgrade every writer, rebuild any previously created indexes, then enable indexed reads. Direct writes to the underlying hashes also require a subsequent rebuild.

### Local test setup

`npm run prepare-it-tests` boots the DragonflyDB container from `docker/dragonfly-compose.yml` on `localhost:6379` (or run `docker compose -f docker/dragonfly-compose.yml up -d --wait` directly), then run the integration tests with `npm run test:integration`.

### Behaviour and limitations

- The original JavaScript predicate always checks candidates, preserving RAM-adapter comparison semantics. Sorting, projection, and most aggregation still run in JavaScript over those candidates. Unindexed predicates and unsupported query shapes retain the full-table fallback; `OR` only uses indexes when both branches can provide complete candidate sets.
- Transactional queries use the table plus buffered writes to preserve read-your-writes. Index changes become visible at commit.
- `useSecondaryIndexes: false` disables index planning for comparisons/debugging. Writes continue maintaining existing indexes.
- `@transactional()` is backed by `RedisContextLock`, which buffers writes on a dedicated connection and commits them atomically with `WATCH`/`MULTI`/`EXEC` optimistic locking.
- `createdBy`/`updatedBy` stamps require a user identity: pass `user` in the adapter config (or an explicit `UUID` flag), otherwise user identification throws `UnsupportedError`.
- Observer events are broadcast on the `decaf:redis:events` pub/sub channel so every process sharing the database refreshes its observers.

### Performance benchmark

`REDIS_URL=redis://localhost:6379 npm run bench:redis -- --baseline-ref <git-ref> --sizes 1000,10000 --iterations 10 --repeat 3` compares the current adapter with the actual Redis adapter source extracted from the selected Git commit (`HEAD` by default). Each variant runs in its own process and isolated Redis namespace, with identical records and repository operations. The runner alternates variant order and saves raw latency samples, p50/p95, cold-start cost, and environment details under `workdocs/benchmarks/`. It measures indexed lookup, membership, due-delivery filtering, primary keys, counts, pagination, an unindexed fallback, and updates. Initial data loading and index backfill are excluded from the warm measurements and reported separately.

The [recorded local run](workdocs/benchmarks/redis-indexes.json) compares commit `d7e5c9a` with this implementation on Redis 8.6.3 / Node 24.16.0. At 10,000 records (512-byte payloads, five measured operations per case, three repetitions), median p50 latencies were:

| Operation | Original | Improved | Speedup |
| --- | ---: | ---: | ---: |
| Indexed equality | 815.21 ms | 2.81 ms | 290× |
| Due-delivery filtering | 2,058.26 ms | 10.84 ms | 190× |
| Primary-key query | 784.96 ms | 0.79 ms | 990× |
| Unfiltered count | 805.04 ms | 0.27 ms | 3,025× |
| Filtered pagination | 4,078.93 ms | 2.90 ms | 1,405× |
| Unindexed fallback | 795.58 ms | 793.28 ms | ≈1× |
| Update | 3.14 ms | 2.82 ms | 1.11× |

The first indexed query, including backfill, took a median 462 ms at 10,000 records. These are sequential Jest-based repository-harness measurements, not production capacity estimates. The Redis regression set (95 distinct tests) passed against both Redis and default-configured Dragonfly; build, lint, and type checks also passed.

### Native Redis versus Decaf overhead

```sh
REDIS_URL=redis://localhost:6379 npm run bench:redis:native -- \
  --sizes 1000,10000 --iterations 200 --warmup 30 --repeat 3 \
  --matches 10 --payload-bytes 512 --out workdocs/benchmarks/redis-native-optimized.json
```

This benchmark builds the package and runs compiled CommonJS under ordinary Node.js, without Jest timing instrumentation. It compares native node-redis commands, direct `RedisAdapter.read()`/`raw()` calls, and repository APIs for reads, counts, indexed equality, membership, due-delivery queries, and pagination.

All three paths use the same connection, stored records, date codec, index Lua, result fields, ordering, and Redis command sequence. Native reads include decoding and mapping stored column names to domain fields; they do not construct Decaf models. The two Decaf paths reuse explicit context flags; child contexts are cleared outside timing before each simulated request so previous requests cannot inflate later samples. Connection setup, context construction, fixture loading, and index backfill are excluded. The adapter path uses prebuilt raw queries; the repository path includes statement building and normal repository processing. Pagination returns its page and total count from one query in every path.

Before each timed block, the harness asserts the complete result against independently generated fixtures and verifies the Redis command sequence. Tracing is removed before warmup and timing. It checks the final result again after measurement. Variant order rotates by case and repetition; explicit garbage collection occurs outside timed blocks. The report contains every latency sample, p50/p95/p99, sequential operations/s, and the median absolute overhead in microseconds. These measurements isolate abstraction overhead rather than compare alternative Redis query algorithms or estimate concurrent production capacity.

`tests/integration/redis-native-benchmark.test.ts` runs the same harness with a small workload to check equivalence and namespace cleanup, without asserting machine-dependent performance thresholds. Its full-record assertions include mapped columns such as `event_id → eventId` and revived Dates.

The [optimized native comparison](workdocs/benchmarks/redis-native-optimized.json) used Redis 8.6.3, Node 24.16.0, 200 measured operations per case, 30 warmups, and three repetitions. At 10,000 records, median p50 latencies across repetitions were:

| Operation | Native | Adapter | Repository |
| --- | ---: | ---: | ---: |
| Read one record | 0.038 ms | 0.058 ms | 0.251 ms |
| Count | 0.032 ms | 0.050 ms | 0.110 ms |
| Indexed equality (10 records) | 0.145 ms | 0.454 ms | 0.600 ms |
| Membership (30 records) | 0.286 ms | 0.849 ms | 1.013 ms |
| Due deliveries (50 records) | 2.227 ms | 3.083 ms | 3.252 ms |
| Page of 5 plus total count | 0.145 ms | 0.450 ms | 0.610 ms |

The [corrected pre-optimization baseline](workdocs/benchmarks/redis-native-corrected-baseline.json) uses the same request-state isolation. Repository equality improved from 0.764 to 0.600 ms, membership from 1.654 to 1.013 ms, and pagination from 1.459 to 0.610 ms. Pagination also halves backend queries; the other cases keep their Redis command sequences. The earlier `redis-native.json` retained child contexts across samples and is superseded for overhead analysis.

The [CPU profile summary](workdocs/benchmarks/redis-optimization-profile.json) identified repeated reflection, per-row logging setup, and date normalization. Batch hydration now shares column resolution and logging setup per query; constructors, property setters, date formats, NULL clearing, and persistence metadata remain intact. Sort directions/types are resolved once per query, and counts avoid sorting. First-page totals share the page's snapshot, with a fallback for custom raw adapters that omit count metadata. Schema changes between queries and custom adapter reversion hooks remain supported.

Remaining costs include core model construction/reflection, decorated date setters, and repository/context wrappers. For a 10-record equality query the measured overhead is about 309 µs through the adapter and 455 µs through the full repository. These costs are still measurable. Further reductions in date normalization and core context handling require work in those shared libraries. The regression set now contains 103 distinct checks, passing on Redis and default-configured Dragonfly; build, lint and type checks pass.

Add `--profile-dir /tmp/redis-cpu --repeat 1` to collect Node CPU profiles. Profiled reports are marked `profiled: true`; use separate unprofiled runs for latency comparisons.

The linked `decoration` metadata cache was measured separately in the [paired metadata comparison](workdocs/benchmarks/redis-metadata-comparison.json). Both modes use the same rebuilt dependencies and adapter code. `--metadata-cache off` installs the previous `Metadata.get()` algorithm only inside benchmark child processes; `--metadata-cache on` uses the linked implementation. Five pairs alternate cache-off/cache-on order, with 10,000 records, 500 measurements per case, 100 warmups, Redis 8.6.3, and Node 24.16.0. The table shows median p50 milliseconds across five processes per mode; positive reductions mean faster.

| Operation | Adapter before | Adapter cached | Reduction | Repository before | Repository cached | Reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Read | 0.0606 | 0.0622 | -2.7% | 0.2354 | 0.2144 | 9.0% |
| Count | 0.0512 | 0.0457 | 10.7% | 0.1165 | 0.1000 | 14.2% |
| Equality | 0.4212 | 0.4473 | -6.2% | 0.6155 | 0.5763 | 6.4% |
| Membership | 0.8640 | 0.9053 | -4.8% | 1.0902 | 1.0069 | 7.6% |
| Due deliveries | 3.1805 | 3.0519 | 4.0% | 3.5538 | 3.3245 | 6.5% |
| Page plus count | 0.4370 | 0.3623 | 17.1% | 0.6698 | 0.5565 | 16.9% |

Repository medians improved across these cases; direct adapter results were mixed. The unchanged native control also varied between runs, and the comparison retains every pair and raw sample rather than treating small differences as guaranteed improvements. The [validation record](workdocs/benchmarks/redis-metadata-validation.json) covers 1,884 passing active tests across decoration, decorator-validation, core, for-nano, for-typeorm, and Redis. Core's filesystem watcher suite passed in an unprivileged container after the host user's exhausted inotify quota prevented its initial run. Existing skipped tests remain listed in the record.

The later date/count regression investigation uses a [matched count audit](workdocs/benchmarks/redis-count-audit.json) and a [short-run control](workdocs/benchmarks/redis-count-short-control.json). The audit compiles legacy/current date utilities and decorators identically, tests two identical production-code controls, and rotates process and variant order. On fixed performance cores, the longer run measured 38.30 µs legacy and 39.35 µs optimized adapter counts (+2.8%), while the unchanged native control shifted +2.8% and identical optimized-code controls differed by +3.0%. Repeating the original 100-warmup/300-sample conditions after reads measured 41.31 versus 41.07 µs (-0.6%). These controls do not reproduce the earlier 14.7% count regression. Function coverage records zero date calls during count, with equality hydration as a positive control. Changing only the client CPU moved identical optimized-code counts from 40.68 µs on a performance core to 96.06 µs on an efficiency core, then back to 39.94 µs on the original core. This establishes substantial hardware sensitivity; the earlier runs did not record their actual CPU placement. The [investigation record](workdocs/benchmarks/redis-count-investigation.json) retains the profiling evidence and hardware checks.

To repeat the count audit with linked sources, replace `CLIENT_CPU` and `PRE_DATE_COMMIT_SHA` below with an available CPU and the decorator-validation commit before the date changes. Put Redis on a separate physical core; record CPU placement on machines with performance and efficiency cores.

```sh
REDIS_URL=redis://localhost:6379 taskset -c CLIENT_CPU \
  node bin/benchmark-redis-count.cjs --baseline-ref PRE_DATE_COMMIT_SHA \
  --module ../decorator-validation --rounds 6 --warmup 3000 --iterations 5000
```

The native runner accepts `--operations count` to isolate count while preserving its original variant rotation, and `--round-offset` to vary that rotation across separate processes. Use `--operation-profile-dir /tmp/count-cpu` for CPU sampling of measured blocks, or `--operation-coverage-dir /tmp/count-calls --operations count,equality` to verify date-call counts against hydration. These diagnostic reports are marked `profiled: true` and are excluded from latency comparisons. The audit's `--operations read,count --variant-order fixed --warmup 100 --iterations 300` reproduces the original short-run warmup history.

## ERPNext adapter

The `./erpnext` export adds an ERPNext v15 persistence adapter implementing the decaf persistence contract on top of the Frappe REST resource API. Each model maps to an ERPNext doctype (its `@table` name), and CRUD runs through `ERPNextClient`, which handles token authentication (`apiKey` + `apiSecret`, falling back to a Frappe session login with `username` + `password`) and error normalization. Queries use the Frappe list API wherever a condition can be expressed as a filter, and the core predicate always applies in memory, so complex conditions stay correct; aggregations are evaluated in memory for the same reason. There is no native transaction support — `@transactional()` is backed by `ERPNextContextLock`.

```ts
import { Repository } from "@decaf-ts/core";
import { ERPNextAdapter, ERPNextCustomer } from "@decaf-ts/integrations/erpnext";

const adapter = new ERPNextAdapter({
  baseUrl: "http://localhost:8181",
  apiKey: process.env.ERPNEXT_API_KEY,
  apiSecret: process.env.ERPNEXT_API_SECRET,
});
await adapter.initialize();

const customers = Repository.forModel(ERPNextCustomer); // ERPNextRepository
await customers.create(new ERPNextCustomer({ customer_name: "ACME Ltd", customer_type: "Company" }));
```

The export also ships seed doctype models (`ERPNextCustomer`, `ERPNextSalesInvoice`, `ERPNextPurchaseInvoice`, `ERPNextSubscription`, `ERPNextPayment`, `ERPNextPromotion`, `ERPNextAccounting`, `ERPNextReport`), `ModelService` subclasses for them (`ERPNextSubscriptionService`, `ERPNextInvoicePaymentService`, `ERPNextReportService`, `ERPNextChartOfAccountsService`), and an injectable HTTP transport so the adapter can run against a mock or a custom client.

**Payment providers.** Config-injectable recurring-capable providers for `stripe`, `sibs` (MBWAY included), `gocardless`, and `bizum` back the `Payment Gateway`, `Payment Request`, `Subscription`, and `Subscription Plan` doctypes. Per-provider settings resolve from the `erpnext.payments` Environment slice (`ERPNextPaymentsEnvironment`) under the explicit `ERPNextPaymentConfig`, and `createERPNextPaymentIntegration({ provider, ... })` builds and initializes the provider in one call:

```ts
import { createERPNextPaymentIntegration } from "@decaf-ts/integrations/erpnext";

const payments = await createERPNextPaymentIntegration({ provider: "stripe", sandbox: true });
```

Every provider supports recurring plans and subscriptions (`registerRecurringPlan` / `createRecurringSubscription`); the `stripe` provider loads the optional `stripe` package at runtime, so install it or inject an SDK/transport through the config.

### Live test stack

The live integration tests run against a throwaway ERPNext v15 stack: boot it with `npm run prepare-it-tests:erpnext` (compose project `decaf-erpnext-integration`, API on `localhost:8181`), opt in with `DECAF_ERPNEXT_IT=1` plus `ERPNEXT_URL` and `ERPNEXT_TOKEN` (`api_key:api_secret`), and tear it down with `npm run teardown-it-tests:erpnext`. The full runbook — token generation, site-setup notes, and the CI bridge-gateway caveat — is in `workdocs/services/erpnext-live-tests.md`.

## Feature flags

The `./feature-flags` export (also re-exported from the package root) provides feature-flag models, readers, a repository/environment-backed `FeatureFlagService`, access-control decorators, and the capability-derived `EngineCapabilityFeatureFlagService`. It also ships the production surface: import-time Decoration extensions on existing decorators, the OpenFeature-shaped engine/providers/OFREP, Nest (`./feature-flags/nest`) and Express (`./feature-flags/express`) route-gate helpers, cache/refresh/invalidation, and audit/metrics/readiness surfaces. See the [Feature flags service doc](./workdocs/services/feature-flags.md) and the [production runbook](./workdocs/runbooks/feature-flags.md).

`EngineCapabilityFeatureFlagService` is a `FeatureFlagService` subclass whose flag values are derived exclusively from a served graph-engine capability manifest — the same shape the as-graph server serves at `GET /graph/engines` (per engine: `engineId` plus `capabilities: [{ feature, verdict }]`, and `defaultEngineId`). Flags are never read from the environment and never from the persistence repository: `syncFromEnvironment()` fails closed with an `InternalError` instead of reading the environment.

Resolution is fail-closed:

- An engine key (`engine<Pascal(engineId)>`) is enabled when the engine appears in the manifest.
- A feature key (`engine<Pascal(engineId)><Pascal(feature)>`) is enabled **only** when the manifest declares that feature `SUPPORTED`. `NOT_SUPPORTED` and `EXTENSION_POINT` verdicts, and features absent from the manifest, resolve to disabled.
- Build keys with the `engineCapabilityFlagKey(engineId, feature?)` helper rather than assembling them by hand, or derive a whole registry from a manifest with `engineCapabilityFlagRegistry(manifest)`.

```ts
import { EngineCapabilityFeatureFlagService } from "@decaf-ts/integrations/feature-flags";

const flags = new EngineCapabilityFeatureFlagService();
await flags.initialize({
  manifest: {
    engines: [
      {
        engineId: "local",
        capabilities: [
          { feature: "codeMode", verdict: "SUPPORTED" },
          { feature: "workflowList", verdict: "SUPPORTED" },
          { feature: "workflowLookup", verdict: "SUPPORTED" },
        ],
      },
      {
        engineId: "dagster",
        capabilities: [{ feature: "suspendResume", verdict: "NOT_SUPPORTED" }],
      },
    ],
    defaultEngineId: "local",
  },
});

flags.isEngineEnabled("local");                        // true
flags.isEngineFeatureEnabled("local", "codeMode");     // true
flags.isEngineFeatureEnabled("dagster", "suspendResume"); // false (fail closed)
flags.isEngineFeatureEnabled("mastra", "pinning");     // false (undeclared engine)
flags.isEnabled("engineLocalWorkflowList");            // true
```

The manifest input is a structural subset of the as-graph manifest, so no import of the as-graph package is required and the dependency direction is preserved. All read paths (`isEnabled`, `resolveFeatureFlags`, `isEnabledForSubject`, `resolveFeatureFlagsForSubject`) resolve against the derived registry only, and `listEnabled()` returns the enabled flags as `FeatureFlag` models without touching a repository.

### OpenFeature-compatible engine, providers, and `@featureFlag`

The feature-flag platform is OpenFeature-shaped: types are local and structural (no hard `@openfeature/server-sdk` dependency), and any standard provider can be wrapped by `OpenFeatureProvider`. `FeatureFlagRuntime` holds the active client; `configure` installs an engine, `useClient` accepts an existing client, and the lazy default is a synchronous environment-backed engine.

```ts
import {
  CompositeFeatureFlagProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagRuntime,
  FeatureFlagService,
  RepositoryFeatureFlagProvider,
  featureFlag,
  featureFlagBootFilter,
} from "@decaf-ts/integrations/feature-flags";

const flagService = new FeatureFlagService();
await flagService.initialize();

await FeatureFlagRuntime.configure({
  provider: new CompositeFeatureFlagProvider([
    new RepositoryFeatureFlagProvider(flagService),
    new EnvironmentFeatureFlagProvider(),
  ]),
});

@featureFlag("billing")                       // whole-component UI + bootstrap route + boot gate
class Invoice extends Model {
  @featureFlag("billing.internalNote")        // per-field UI gate
  internalNote!: string;
}

@featureFlag({ routes: "request", hideAs: 404 }, "billing")
class BillingController {
  @featureFlag("billing.invoices") list() {}
}

await service.boot(featureFlagBootFilter());
```

Provider keys are opaque/raw (`billing.v2` stays `billing.v2`); legacy environment keys remain available through normalized aliases. Environment flags load from the `featureFlag` tree via `FEATURE_FLAG__<KEY>` (double underscore between the prefix and key); for example `FEATURE_FLAG__BILLING_V2=true`. Malformed/disabled values follow the truth table: `{}`/`{ rolloutPercent: 25 }` are enabled, while `false`, `0`, `"false"`, and `{ enabled: false }` are disabled.

Available providers: `EnvironmentFeatureFlagProvider`, `RepositoryFeatureFlagProvider`, `EngineManifestFeatureFlagProvider`, `CompositeFeatureFlagProvider`, `NoopProvider`, mutable `InMemoryFeatureFlagProvider`, `OpenFeatureProvider`, `OfrepProvider`, and the composition gates `AccessGateProvider`, `AuthGateProvider`, `AccountGateProvider`, `PrerequisiteGateProvider`, and `RolloutGateProvider`. `RepositoryFeatureFlagProvider` and the engine swap snapshots atomically and never throw from a synchronous getter; a read before initialization returns the caller default with `PROVIDER_NOT_READY`, and a missing key returns `FLAG_NOT_FOUND`.

Route gating is split: model routes use the existing bootstrap `@BlockOperations` path (the route is not generated when the flag is off), while controller/method/repository-route gates are request-phase metadata in `for-http/server` (`RouteGateMetadata`, `appendRouteGate`, `routeGatesFor`, `evaluateRequestRouteGates`) consumed by the framework adapters. `@featureFlag` writes the UI gate under the literal `ui.visibility-gates` metadata key (class target) or `ui.properties.<field>.visibility-gates` (field target), the model/service boot key, and request route gates as appropriate; old names (`featureFlags`, `renderIfFeature`, `hideOnFeature`, `blockFeatureOperations`) remain as deprecated aliases.

Rev 2 production setup (details and examples in the [service doc](./workdocs/services/feature-flags.md)):

- **Import-time Decoration extensions:** importing `@decaf-ts/integrations/feature-flags` registers append-only, idempotent `Decoration.for(existingKey).extend(...)` extensions on existing decorators (`@table`/`@column`/`@query`/`@auth`/`@route`/`@injectable`/`@service`, validation, and UI decorators); no-op without `@featureFlag` metadata, signatures unchanged. `@featureFlag` is the sole explicit rule carrier; `package.json#sideEffects` retains registration in bundlers.
- **Module placement:** engine/providers/decorators and the Nest `FeatureFlagModule` / Express `installFeatureFlagExpressRouteGateEvaluator` live here with no Angular dependency; Angular DI/signals live only in the separate `@decaf-ts/for-angular/feature-flags` entry. Both server helpers install a default route-gate evaluator backed by `FeatureFlagRuntime.client()` (404 default, 403 via `hideAs`; fail closed).
- **`@featureAuth`:** deprecated metadata-only legacy alias (`feature-flags:auth`); not auth, not a feature+auth/namespace combiner, no enforcement. Stack `@auth`/`@uiguard`, `@namespace(...)`, and `@featureFlag(...)` independently; auth-context gate providers are app-supplied.
- **Cache/refresh/invalidation:** default TTL and polling interval 60 000 ms (`0` = no-cache; polling opt-in), `maxStaleMs` defaults to TTL; fail-closed default never serves stale beyond TTL, with `repositoryFailurePolicy: "ignore"` + `onRepositoryError` as the bounded opt-in degraded mode. Shared-repository polling is the multi-instance baseline, with optional Redis pub/sub and opt-in OFREP SSE.
- **Vendor stance:** OFREP 0.4 + structural OpenFeature wrapper only (`@openfeature/server-sdk` 1.x is test-only); native vendor adapters are non-goals and any future one is a separately scoped plan.

## Credentials and namespace RLS

The `./namespaces` export adds namespaced credential management and the row-level-security bootstrap on top of the authorization scaffold.

**Credential management.** The `Credential` model is the namespaced credential *metadata* record (tenant / org unit / owner principal, name, credential type, provider, expiry); the secret value itself is stored encrypted at rest through the model-backed `ModelSecretService` (`@decaf-ts/crypto` AES envelopes, RLS-scoped `secrets` rows). `ModelSecretService` enforces `(name, version)` uniqueness: `store` and `rotate` reject a combination already held by another row with a `SECRET_ALREADY_EXISTS` error before writing (`rotate` excludes the row being updated), and name-based operations (`retrieve`, `delete`, `metadata`, `rotate`) resolve the newest `updatedAt` row deterministically when several match. `CredentialService` manages the lifecycle — `createCredential`, `rotateCredential`, `getCredential`, `listCredentials`, `markCredentialUsed`, `deleteCredential` — and deliberately exposes no `resolveCredentialSecret`-style retrieval: secret values resolve through the context-bound, RLS-restricted secret path.

**Namespace RLS.** `sql/002_rls.sql` is generated from `src/namespaces/rls/rls.template.ts` (never edit it by hand) and enforces reader/writer/admin semantics (`namespace.read` / `namespace.write` / `namespace.admin` permission keys; `namespace-reader` / `namespace-writer` / `namespace-admin` default role keys) across the org-unit closure and principal identity: readers see content tables only, writers additionally write non-administrative rows, admins see everything (administrative tables — `permissions`, `roles`, `role_permissions`, `role_assignments`, `inheritance_blocks`, `storage_bindings` — are admin-only), and users always see their own identity rows and their own credentials/secrets.

```ts
import {
  CredentialService,
  RlsBootstrapService,
  runAsPrincipal,
} from "@decaf-ts/integrations/namespaces";
import pg from "pg";

// Apply the generated RLS template through any pg-shaped executor.
const admin = new pg.Client({ connectionString: process.env.DECAF_PG_URL });
await admin.connect();
const rls = await new RlsBootstrapService().boot(admin);
await rls.apply();                       // idempotent; safe on every deployment

// Bind the acting principal for request-scoped reads (transaction-local).
await rls.setPrincipal(principalId);

// ...or run a callback inside a transaction with the principal bound
// (rolls back by default; pass { commit: true } for real writes).
await runAsPrincipal(admin, principalId, async (executor) => {
  /* RLS-scoped queries */
});

// Credential lifecycle (secret value encrypted at rest via ModelSecretService).
const credentials = new CredentialService();
const credential = await credentials.createCredential({
  tenantId,
  name: "smtp-relay",
  credentialType: "smtp",
  secret: { host: "...", username: "...", password: "..." },
});
```

SQL prerequisites (in order): `sql/001_constraints.sql` (namespace schema), `sql/004_credentials.sql` (credential/secret namespacing columns + indexes; the unique `uq_secrets_name_version (name, coalesce(version, ''))` index enforces one row per `(name, version)` — versions are optional, so `NULL` versions collapse to `''` — and a fail-closed guard aborts the script while legacy duplicate `(name, version)` rows exist), then `sql/002_rls.sql` (RLS template — applied via `RlsBootstrapService.apply()` or a migration runner; `apply()` requires the connecting role to be `SUPERUSER` or `BYPASSRLS` and fails closed with an `RlsFunctionOwnerError` before any DDL otherwise) before request-scoped traffic reaches the database.

**Infrastructure credentials.** The `./secrets` export adds `FsSecretService` — a filesystem-backed, AES-encrypted (`decaf.fs-secret.v1` envelopes, `0o700` root / `0o600` files, default `.decaf/secrets`) secret store for infrastructure credentials. It is never enumerable (`list`/`metadata` throw) and is configured through the `secrets.fs` Environment slice (`rootPath`, `keySecret`, `keyId`) or an explicit boot config; the `keySecret` is mandatory. `InfraCredentialBootstrap.ensure(seeds)` seeds infra credentials idempotently at initialization time, and `retrieve(name)` reads a value immediately before use:

```ts
import { createInfraCredentialBootstrap } from "@decaf-ts/integrations/secrets";

const infra = await createInfraCredentialBootstrap({ keySecret: "infra-master-key" });
await infra.ensure([{ name: "smtp/relay", value: { host: "...", password: "..." } }]);
const { host, password } = await infra.retrieve("smtp/relay");
```

## SMTP email delivery

`@decaf-ts/integrations/comms/email` exports `SmtpClient`. `SmtpClient` delegates the SMTP protocol to the optional **`nodemailer`** peer (the same library n8n uses) instead of hand-rolling the wire protocol, while keeping the same `connect`/`send`/`close` surface over a pre-built raw MIME message:

- `secure: true` opens an implicit-TLS socket from the first byte (default port `465`); `secure: false` (default) connects in plaintext and upgrades via STARTTLS (default port `587`).
- Fail-closed plaintext AUTH: with credentials configured, the session must be encrypted before `AUTH LOGIN` is attempted; `allowPlaintextAuth` is the explicit opt-out for servers that cannot offer TLS.
- Envelope addresses are validated before they reach any SMTP command.

```ts
import { SmtpClient, buildEmail } from "@decaf-ts/integrations/comms/email";

const client = new SmtpClient({
  host: "smtp.example.com",
  port: 587,
  username: "noreply@example.com",
  password: process.env.SMTP_PASSWORD,
});
await client.connect();
const mail = buildEmail({ from: "noreply@example.com", to: ["ops@example.com"], subject: "Nightly report", text: "All systems nominal." });
await client.send(mail.from, mail.recipients, mail.raw);
await client.close();
```

`EmailService` is a plain undecorated class: construct it directly and boot it with an explicit configuration object (see [Constructing and booting services](#constructing-and-booting-services)). `EmailService` resolution is fail-closed on plaintext AUTH: after merging the explicit config over the `comms.email` environment slice, `initialize()` defaults an unresolved `allowPlaintextAuth` to `false`, so credentials are only sent over a TLS-protected session unless the effective config explicitly opts in — an environment-only `allowPlaintextAuth: true` no longer reaches a boot whose explicit config omits the key (for the fully environment-free node path, see [Hermetic boot for node consumers](#hermetic-boot-for-node-consumers)).

## Filesystem search and ripgrep binary

`@decaf-ts/integrations/fs/search` exports `RipgrepSearch`/`createRipgrepSearch` (bounded glob and grep over ripgrep), `ensureRipgrepBinary`, `resolveRipgrepBinary`, `ripgrepCachePath`, `RIPGREP_VERSION`/`RIPGREP_RELEASES`, and the typed `Search*Error` classes. `./fs` and `./fs/patch` are also published subpaths.

The package no longer ships a vendored ripgrep executable, and the search module **never** falls back to a host-installed `rg` from `PATH`. Resolution order is:

1. **Explicit override** — `binaryPath` option, `DECAF_RIPGREP_BINARY`, or `HARNESS_RIPGREP_BINARY`. Overrides are trusted configuration and are not checksum-verified; a missing path fails with `SearchBinaryMissingError`.
2. **Packaged candidate** — `assets/ripgrep/<platform>-<arch>/<rg|rg.exe>`, re-verified against the pinned executable SHA-256 when the platform is pinned.
3. **Cache** — `<cacheRoot>/decaf-ts/ripgrep/<version>/<platform>-<arch>/<rg|rg.exe>`, re-verified against the pinned executable SHA-256. A tampered cache fails closed (or is replaced by a verified download when `ensureRipgrepBinary()` is used and download is enabled).
4. **On-demand download** — the pinned official release (currently ripgrep 15.2.0 for `linux-x64`), verified by archive and executable SHA-256, extracted with strict tar checks, and written atomically to the cache (`0o755`).

`<cacheRoot>` resolves in order: `cacheDir` option → `DECAF_RIPGREP_CACHE_DIR` → `XDG_CACHE_HOME` (or `LOCALAPPDATA` on Windows) → `~/.cache`. `DECAF_RIPGREP_DOWNLOAD=0` (or `download: false`) disables network fetching; when no local binary exists, or when the platform has no pinned release, resolution fails closed with `SearchBinaryMissingError` (`SEARCH_BINARY_MISSING`).

Download hardening: HTTPS only, GitHub host allowlist on initial and redirect URLs (at most 5 redirects), 32 MiB archive cap, 64 MiB bounded gunzip, 60 s total deadline, strict tar header-checksum/octal-size/exact-path validation, `timingSafeEqual` SHA-256 comparison, and atomic temp-file + rename cache writes. See [`src/assets/ripgrep/README.md`](./src/assets/ripgrep/README.md) for the pinned version, checksums, cache paths, override semantics, and license.

```ts
import { RipgrepSearch } from "@decaf-ts/integrations/fs/search";

const search = new RipgrepSearch({ timeoutMs: 10_000 });
const glob = await search.glob({ pattern: "**/*.ts", path: "src" });
const grep = await search.grep({ pattern: "SearchBinaryMissingError", path: "src" });
```

## Constructing and booting services

The comms/devops/io/blob/secret/HTTP services are plain undecorated classes — no `@service()` registration, no auto-singleton, and no auto-boot. Construct the service directly and call `boot(config)` with an explicit configuration object:

```ts
import { SlackService } from "@decaf-ts/integrations/comms/slack";

const slack = await new SlackService().boot({ token: process.env.SLACK_TOKEN });
```

`boot(config)` delegates to `initialize()`, which merges the explicit config over any values resolvable from the matching `CommsEnvironment`/`DevopsEnvironment`/`IoEnvironment` slice; the explicit object always wins. For fully explicit, environment-free configuration, pass every required field in the boot config object.

### Hermetic boot for node consumers

Plain `.boot(config)` merges the matching Environment slice under the explicit config — keys absent from the config object inherit their Environment values. That is the intended behavior for application code, but graph-node execution must stay Environment-hermetic (SAA-1305 finding F1): a node booting `EmailService` must not silently pick up an environment `comms.email.allowPlaintextAuth=true` opt-in, and an Environment `timeout` must not reach an `HttpApiService` node boot.

`@decaf-ts/integrations/shared/http` therefore exports `bootWithoutEnvironment(service, config, ...rest)`, which boots a service with Environment-derived configuration disabled for that one call:

```ts
import { EmailService } from "@decaf-ts/integrations/comms/email";
import { bootWithoutEnvironment } from "@decaf-ts/integrations/shared/http";

// The comms.email environment slice is ignored for this boot:
// allowPlaintextAuth stays false unless the explicit config sets it.
const email = await bootWithoutEnvironment(new EmailService(), {
  provider: "smtp",
  host: "smtp.example.com",
  port: 587,
  username: "noreply@example.com",
  password: process.env.SMTP_PASSWORD,
});
```

- **Fail closed:** the explicit config object is mandatory — a missing or non-object config throws a `ValidationError` instead of falling back to Environment configuration.
- **No Environment for that boot:** the service's own `configFromEnvironment()` hook is shadowed with `() => undefined` for the duration of the single `boot()` call, so keys absent from the explicit config stay unset instead of inheriting the Environment slice.
- **Restored afterward:** the original `configFromEnvironment()` descriptor is put back (or removed, when the service had none) in a `finally` block after the boot; the shadowing is per-instance and never touches the prototype, so other service instances are unaffected and teardown stays safe.
- **Same boot contract:** remaining `boot()` arguments (e.g. a decaf `Context`) are forwarded unchanged, and the same service instance is returned, booted.

All 13 as-graph node kinds that boot integrations services (comms, devops, io, and storage/blob) boot through this helper — use it for any node-side or automated boot where Environment-derived configuration must not leak into the explicit boot config. Plain `.boot(config)` remains correct for application code that wants the environment merge.

## Optional provider SDK loading

Optional provider SDKs are imported dynamically on first use rather than at module load, so importing the package root or a subpath does not load SDKs for providers you do not use:

- `axios` is loaded through `loadAxios()` from `@decaf-ts/integrations/shared/http` by `HttpApiService`, Keycloak services, Kibana services, and `TeamsService`.
- `frappe-js-sdk` loads inside the ERPNext client; `form-data` loads in the Kibana dashboard export; `redis` loads in the Redis transport/context lock/indexes; `ssh2`, `imapflow`, and `nodemailer` load in their respective providers.
- AWS/Azure/GCS blob SDKs and AWS/Azure/GCP/Kubernetes secret SDKs load when the provider is initialized or first used. `@nestjs/common` is imported type-only by the Nest logger adapter. `@sentry/node` (optional peer) loads through the `./sentry` runtime shim on first use; the package root and `./sentry` import stay Sentry-free until then. The separate `./sentry/angular` entry point statically imports `@angular/core` and `@angular/router` (declared optional peers), never imports `@decaf-ts/for-angular` or `@sentry/*` statically, and loads `@sentry/angular`/`@sentry/browser` lazily through its Angular runtime shim on first use.

Intentionally static imports: `redis/adapter.ts` (`createClient`, required by the synchronous `RedisAdapter.getClient()` contract), `cron-parser` (synchronous cron validation), and `reflect-metadata` (decorator metadata load-order side effect).

## Optional peer dependencies

Optional peers are declared in `peerDependenciesMeta` and resolved lazily on first
use; install only the packages for the providers/backends you use. Each is also a
dev dependency.

| Peer group | Packages | Needed for |
|:-----------|:---------|:-----------|
| Kubernetes | `@kubernetes/client-node` (`^2.0.2`) | `KubernetesSecretService` |
| Email | `nodemailer` (`^10.1.7`), `imapflow` (`^1.7.1`) | SMTP delivery (`SmtpClient`, `EmailService` SMTP path) and IMAP mailbox access (`comms/imap`, `EmailService` inbox) |
| ERPNext | `frappe-js-sdk` (`^1.14.1`), `stripe` (`^18.0.0`) | ERPNext REST transport and the Stripe payment provider |
| Redis | `redis` (`^6.3.0`) | Redis/Dragonfly persistence adapter |
| AWS | `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@aws-sdk/client-secrets-manager` | S3-compatible blob store and AWS Secrets Manager |
| Azure | `@azure/identity`, `@azure/keyvault-secrets`, `@azure/storage-blob` | Azure Key Vault secrets and Azure Blob storage |
| Google Cloud | `@google-cloud/secret-manager`, `@google-cloud/storage`, `@grpc/grpc-js` | Google Secret Manager and GCS blob storage |
| NestJS | `@nestjs/common`, `@decaf-ts/for-nest` | Nest auth module/integration helpers |
| Sentry | `@sentry/node` (`^11.30.0`); `@sentry/angular`, `@sentry/browser` (`^11.30.0`) and `@angular/core`, `@angular/router` (`^21.2.0`) for `/sentry/angular` | Optional Sentry logger/transport, spans, and request middleware (`./sentry`, `./sentry/nest`, `./sentry/http`), plus Angular providers/error handler/navigation enrichment (`./sentry/angular`; Angular core/router required by apps importing that entry, Sentry peers lazy); Node >=22.12 for `@sentry/node` |
| HTTP & forms | `axios`, `form-data` | HTTP-based service transport and multipart uploads |
| SFTP/SSH | `ssh2` | SFTP helpers and SSH devops |
| Scheduling | `cron-parser` | Cron trigger parsing |
| Metadata | `reflect-metadata` | Decorator metadata in consumer runtimes |

`pg` is not declared in `peerDependenciesMeta`; install it (`npm i pg`) in
applications or integration tests that drive `RlsBootstrapService` / the
namespace RLS migration against Postgres.

## Integration-test infrastructure

`npm run prepare-it-tests` boots all Dockerized IT infrastructure with `--wait` health gating:

- `docker/dragonfly-compose.yml` — DragonflyDB (Redis-compatible) on `localhost:6379` (Redis adapter ITs).
- `docker/postgres-compose.yml` — `postgres:16` on host port `55435`, db `decaf_integration`, user `decaf` (RLS matrix, credential, and model-secret ITs; override the connection string with `DECAF_PG_URL`, default `postgresql://decaf:decaf-integration@localhost:55435/decaf_integration`).
- `docker/mailpit-compose.yml` — Mailpit SMTP sink on `1025` (HTTP API/UI on `8025`), accepting any AUTH including plaintext so the SMTP credential path is exercisable locally (Email ITs).
- `docker/azure-blob-compose.yml` — Azurite Blob Storage emulator on `localhost:10000` (Azure Blob integration tests).
- `docker/erpnext-compose.yml` — ERPNext v15 stack on `localhost:8181` (ERPNext adapter live ITs). `prepare-it-tests` also runs `prepare-it-tests:erpnext`; the stack can be booted standalone with `npm run prepare-it-tests:erpnext`, while live tests remain opt-in via `DECAF_ERPNEXT_IT=1` — see [ERPNext adapter](#erpnext-adapter) and `workdocs/services/erpnext-live-tests.md`.

Kubernetes secret integration tests are opt-in because they need a live cluster. Start minikube, point `KUBECONFIG` at it, and run the suite explicitly:

```bash
minikube start
npm run test:integration:kubernetes
```

The suite creates a disposable namespace, exercises the full CRUD contract, and deletes the namespace afterwards. Without a reachable cluster (and `KUBECONFIG`) it is skipped.

Run the integration tests with `npm run test:integration`.

## Service guides

- [Keycloak services](./workdocs/services/keycloak.md)
- [Kibana services](./workdocs/services/kibana.md)
- [Nest integration helpers](./workdocs/services/nest.md)
- [Docker Compose service](./workdocs/services/docker-compose.md)
- [Secret services](./workdocs/services/secrets.md)
- [Feature flags](./workdocs/services/feature-flags.md)
- [ERPNext live tests](./workdocs/services/erpnext-live-tests.md)
- [Sentry integration](./workdocs/services/sentry.md)

## Compatibility notes (SAA-5421)

- **Vendored ripgrep binary removed.** The 5.4 MB `src/assets/ripgrep/linux-x64/rg` executable is no longer tracked. Search resolves an explicit override, a verified packaged/cached binary, or downloads the pinned ripgrep 15.2.0 release on demand. Platforms without a pinned release or installation with `DECAF_RIPGREP_DOWNLOAD=0` fail closed with `SearchBinaryMissingError` (`SEARCH_BINARY_MISSING`); set `DECAF_RIPGREP_BINARY` (or `HARNESS_RIPGREP_BINARY`) to supply a binary, and there is no host `PATH` fallback.
- **Namespaces deep path deprecated.** Import from `@decaf-ts/integrations/namespaces` or `@decaf-ts/integrations/namespaces/services` (or `./namespaces/models`, `./namespaces/rls`). `src/namespaces/org-based-authorization-system.services.ts` remains only as a compatibility re-export shim and is not in the `package.json` exports map.
- **Additional subpath exports.** Twenty-nine barrels gained published subpaths (for example `./fs`, `./fs/search`, `./namespaces/services`, `./secrets/model`, `./blob/core`, `./keycloak/services`, `./kibana/services`); no existing export was removed and the `./secrets/oneppassword` alias is preserved alongside `./secrets/onepassword`.
- **Optional provider SDKs load lazily.** No runtime API changed, but missing optional peers are reported at first use rather than at import time; install the peers for the providers you actually use.

## FAQ and known issues

- **Which import path should I use for `ModelSecretService` or `FsSecretService`?**
  Use `@decaf-ts/integrations/secrets` or the dedicated `./secrets/model` and
  `./secrets/fs` subpaths (both are published in `package.json`; `./secrets/core`
  and `./secrets/credentials` are published too).
- **Why does filesystem search fail with `SEARCH_BINARY_MISSING`?** No packaged
  or verified cached ripgrep exists and either the platform has no pinned release
  or downloads are disabled (`DECAF_RIPGREP_DOWNLOAD=0`). Install a matching
  packaged binary, point `DECAF_RIPGREP_BINARY`/`HARNESS_RIPGREP_BINARY` at an
  executable, or enable download for a pinned platform. The search module never
  falls back to a host-installed `rg`, and cached executables are re-verified
  against the pinned SHA-256 before use.
- **Which namespaces import path should I use?** Use
  `@decaf-ts/integrations/namespaces` or the dedicated
  `@decaf-ts/integrations/namespaces/{models,rls,services}` subpaths. The old
  deep `org-based-authorization-system.services` module is a deprecated
  compatibility re-export shim and is not a published subpath.
- **Which blob providers exist?** `local`, `memory`, `s3`, `minio`, `r2`,
  `azure-blob`, and `gcs`. There is no IPFS blob provider in this module.
- **Where is `SmtpClient` exported?** From `@decaf-ts/integrations/comms/email`;
  there is no `@decaf-ts/integrations/smtp` subpath.
- **Why didn't my service see my config?** Services are plain classes: construct
  and `await instance.boot(config)` (or `initialize(config)`) before use. Plain
  `boot` merges the matching Environment slice under the explicit config; use
  `bootWithoutEnvironment(service, config)` from `shared/http` for hermetic
  graph-node boots.
- **Why does `RlsBootstrapService.apply()` throw `RlsFunctionOwnerError`?** The
  executor role must be `SUPERUSER` or `BYPASSRLS`; `apply()` fails closed before
  any DDL otherwise. Apply `sql/001_constraints.sql` and `sql/004_credentials.sql`
  before the generated `sql/002_rls.sql` template.
- **Why did a blob call fail before `initialize()`?** `BlobStoreFactory.create`
  returns an uninitialized service; call `await service.initialize(config)` (and
  for Azure emulators, create the container first).
- **Can I use `@decaf-ts/integrations/nest` with a real IdP?** Yes; the handler
  verifies the token through the injected Decaf `JwtService`. `KeycloakAuthHandler`
  extracts roles/identity; use `KeycloakNamespaceAuthHandler` for namespace scopes.
- **Which peer packages are required?** Only those for the provider you import;
  see [Optional peer dependencies](#optional-peer-dependencies). Optional SDKs
  load lazily on first use, so missing peers surface when the provider is used.
- **How do I enable Sentry?** Install the optional `@sentry/node ^11.30.0` peer
  (Node >=22.12), call your own `Sentry.init(...)`, then
  `installSentry({ mode: "factory" | "transport" })` once per process. Never
  combine Sentry's native pino/winston bridges with the decaf sink; see
  [Sentry integration](./workdocs/services/sentry.md).
- **How do I enable Sentry in Angular?** Import
  `@decaf-ts/integrations/sentry/angular` before route classes are decorated,
  keep `Sentry.init` app-owned (include `browserTracingIntegration()`), and add
  `provideDecafSentryAngular()` or `DecafSentryAngularModule.forRoot()` to the
  app providers. Angular apps need `@angular/core`/`@angular/router ^21.2.0`;
  `@sentry/angular`/`@sentry/browser ^11.30.0` stay optional and load lazily.
  See [Sentry integration](./workdocs/services/sentry.md).
- **Why is a captured Sentry error marked `decaf.reconstructed`?** The record
  arrived through a serialized path without a live `Error`; the mapper rebuilt
  it only from complete `name`/`message`/`stack` fields. Use a record-aware
  `SentryTransport` to preserve the real instance on `LogRecord.error` (it is
  still cloned and sanitized at Sentry egress). `decaf.correlation_id`
  is not guaranteed uniform across contexts/workers (ON HOLD).

## Notes

- Each subpath can be imported independently; every `src/**/index.ts` barrel is published in `package.json` `exports`.
- Peer dependencies are marked optional so consumers only install what they actually use; SDK peers load lazily on first use, except `@angular/core`/`@angular/router`, which are required at import time by the separate `./sentry/angular` entry point.
- The package is intended to be consumed from the Decaf workspace, but it is self-contained at the source level.
