# Kibana Services

`@decaf-ts/integrations/kibana` provisions Kibana spaces, data views, dashboards,
roles, users, and auth-backed helpers through [`KibanaService`](../../src/kibana/services/KibanaService.ts).

## When To Use It

Use this package when you need to:

- create a Kibana space for a tenant or realm
- build and create one or more data views
- seed default dashboards
- create roles and users in Kibana
- produce embed URLs for dashboards

## Core Flow

1. Create a `KibanaService`.
2. Call `await service.initialize(config)` with a `KibanaSetupConfig` (includes
   `id`, `host`, `es_host`, `protocol`, `realm`, `realmApiUser`, and optional
   `space`, `dataViews`, `role`, `dashboards`, `adminApiUser`).
3. Call `setupOrganization(config?)` to build the full tenant shape.

```ts
import { KibanaService, KibanaSetupConfig } from "@decaf-ts/integrations/kibana";

const config: KibanaSetupConfig = {
  id: "acme",
  protocol: "https",
  host: "kibana.example.com",
  es_host: "elasticsearch.example.com",
  realm: "acme",
  realmApiUser: {
    username: "kibana-admin",
    password: process.env.KIBANA_ADMIN_PASSWORD!,
  },
};

const service = new KibanaService();
await service.initialize(config);
```

## Service Responsibilities

- [`KibanaSpaceService`](../../src/kibana/services/KibanaSpaceService.ts): create, update, and delete spaces.
- [`KibanaDataViewService`](../../src/kibana/services/KibanaDataViewService.ts): create, update, and manage data views.
- [`KibanaRoleService`](../../src/kibana/services/KibanaRoleService.ts): create and update Kibana roles.
- [`KibanaUserService`](../../src/kibana/services/KibanaUserService.ts): create and update users.
- [`KibanaDashboardService`](../../src/kibana/services/KibanaDashboardService.ts): clone dashboards and generate embed URLs.
- [`KibanaAuthService`](../../src/kibana/services/KibanaAuthService.ts): handle auth-related calls and tokens.

## Typical Usage

### Full organization bootstrap

`setupOrganization(config?)` creates the space, clones default dashboards,
creates data views, creates the role, creates the tenant user, and verifies the
space setup.

```ts
await service.setupOrganization(config);
```

### Building data views

`KibanaIndexBuilder` (also used by `createDefaultKibanaDataViewConfigs(realm)`)
builds `KibanaDataViewConfig` objects with `exact`, `prefix`, and
`logger-generated` match modes (plus logger-generated compounding on other
modes):

```ts
import {
  KibanaIndexBuilder,
  KibanaIndexMatchMode,
} from "@decaf-ts/integrations/kibana";

const dataView = new KibanaIndexBuilder()
  .setMatchMode(KibanaIndexMatchMode.PREFIX)
  .setPrefix("filebeat-pla-acme")
  .setId("filebeat_pla_acme")
  .setName("PLA Filebeat Logs (acme)")
  .setTimeFieldName("@timestamp")
  .setAllowNoIndex(true)
  .build();

await service.createDataView("acme", dataView);
```

### Dashboard embeds

Use `generateDashboardEmbedUrl()` when you need an embeddable URL for a dashboard widget.

```ts
const url = service.generateDashboardEmbedUrl({
  space: "acme",
  dashboardId: "12345",
  showTimeFilter: true,
});
```

### Targeted operations

Use the delegated methods when you only need one change:

- `createSpace`, `updateSpace`, `deleteSpace`
- `createDataView`, `updateDataView`, `createDataViews`, `setDefaultDataView`
- `createRole`, `updateRole`
- `createUser`, `updateUser`
- `cloneDefaultDashboards`, `verifySpaceSetup`

## Logging And Errors

- Methods are wrapped in the Decaf contextual logging flow through `logCtx(...)`.
- HTTP errors are translated to Decaf errors before leaving the service boundary.
- `parseError()` is intentionally protected and only used for error translation.

## FAQ and known issues

- **Why does `initialize()` fail?** `KibanaSetupConfig` requires `id`, `host`,
  `es_host`, `protocol`, `realm`, and `realmApiUser`; `createDataView` and the
  other targeted methods require `initialize()` first.
- **Is there a `deleteDataView` helper?** No. The service exposes
  `createDataView`/`updateDataView`/`createDataViews`/`setDefaultDataView`; remove
  data views through the Kibana API directly if needed.
- **How do I compute a data view title?** Use `KibanaIndexBuilder.build()` (or
  `createDefaultKibanaDataViewConfigs(realm)`); do not hand-compose wildcard
  patterns.
