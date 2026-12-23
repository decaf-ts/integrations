# Keycloak Services

`@decaf-ts/integrations/keycloak` provides a staged provisioning flow for
Keycloak. The top-level [`KeycloakService`](../../src/keycloak/services/KeycloakService.ts)
coordinates the lower-level realm, user, role, client, identity-provider, and
auth services.

## When To Use It

Use this package when you need to:

- create or update realms
- create service accounts and realm users
- assign realm or client roles
- provision clients and identity providers
- configure external identity federation / broker providers
- delete a provisioned organization/realm

## Core Flow

1. Create a `KeycloakService`.
2. Call `await service.initialize(config)` with a `KeycloakSetupConfig` (the
   realm identifier is `id`; a `client` definition is required, and API users
   need `realm`, `apiClientId`, `username`, and `password`).
3. Use `setupKeycloak(config)` for the admin-user bootstrap, `setupOrganization(config)`
   for the full tenant bootstrap, or call the narrower methods for one concern.

```ts
import { KeycloakService, KeycloakSetupConfig } from "@decaf-ts/integrations/keycloak";

const config: KeycloakSetupConfig = {
  id: "acme",
  protocol: "https",
  host: "keycloak.example.com",
  adminApiUser: {
    realm: "master",
    apiClientId: "admin-cli",
    username: "admin",
    password: process.env.KEYCLOAK_ADMIN_PASSWORD!,
  },
  rootApiUser: {
    realm: "master",
    apiClientId: "admin-cli",
    username: "root",
    password: process.env.KEYCLOAK_ROOT_PASSWORD!,
  },
  client: {
    clientId: "acme-app",
    secret: process.env.KEYCLOAK_CLIENT_SECRET!,
    clientName: "Acme App",
    redirectUris: ["https://app.example.com/*"],
    webOrigins: ["https://app.example.com"],
  },
};

const service = new KeycloakService();
await service.initialize(config);
```

## Service Responsibilities

- [`KeycloakRealmService`](../../src/keycloak/services/KeycloakRealmService.ts): create, edit, and delete realms; set client-role mapper attributes.
- [`KeycloakUserService`](../../src/keycloak/services/KeycloakUserService.ts): create users, edit users, remove users, and manage realm membership.
- [`KeycloakRoleService`](../../src/keycloak/services/KeycloakRoleService.ts): grant realm roles and client roles to users; create realm roles.
- [`KeycloakClientService`](../../src/keycloak/services/KeycloakClientService.ts): resolve client UUIDs and configure client-level access.
- [`KeycloakIdentityProviderService`](../../src/keycloak/services/KeycloakIdentityProviderService.ts): manage identity providers and broker providers.
- [`KeycloakAuthService`](../../src/keycloak/services/KeycloakAuthService.ts): fetch, refresh, validate, and log out access tokens.

## Typical Usage

### Full bootstrap

Use `setupKeycloak()` when you want the service to provision the admin API user
and grant it realm access.

```ts
const bootstrapped = await service.setupKeycloak(config);
```

### Organization provisioning

Use `setupOrganization(config)` when the realm, client, roles, users, and
dashboards are part of a single tenant bootstrap step. `setupOrganizationSSO(config)`
and `setupBrokerIdentityProvider(config)` cover external identity federation.

```ts
await service.setupOrganization(config);
await service.deleteOrganization("acme");
```

### Targeted operations

Use the delegated methods when you only need one change:

- `addRealm`, `editRealm`, `removeRealm`
- `setClientRoles`
- `addUserToRealm`, `editUser`, `removeUserFromRealm`
- `addRealmRolesToUser`, `addClientRolesToUser`
- `createRealmRole`, `createClient`
- `deleteAdminApiUser`

### Client role claims (Keycloak 26)

Configure the built-in `roles` client scope's `client roles` mapper when creating
a realm through `addRealm`, `KeycloakRealmService.createRealm`, or
`setupOrganization`:

```ts
config.clientRoles = {
  "id.token.claim": "true",
  "userinfo.token.claim": "true",
};
await service.initialize(config);
await service.addRealm(config.id, { displayName: "Acme" });
```

`KeycloakSetupConfig.clientRoles` accepts any mapper attribute as a string key
and string value (`Record<string, string>`). Realm creation merges the supplied
attributes into the existing mapper configuration. When `clientRoles` is omitted,
the mapper retains Keycloak's defaults. `setupOrganization(config)` uses the
provided setup config's `clientRoles`.

When calling `KeycloakRealmService.createRealm` directly, include `clientRoles`
in its existing realm payload argument alongside fields such as `displayName`.
The service applies these settings to the mapper after creating the realm and
excludes them from the realm POST body.

For an existing realm, pass the settings explicitly:
`await service.setClientRoles("acme", { "userinfo.token.claim": "false" })`.
The method preserves all mapper attributes that were not supplied. These settings
configure claims; use `addClientRolesToUser` to grant roles to users.

The test Compose files pin Keycloak `26.8.2`, use `KC_BOOTSTRAP_ADMIN_*`, and probe
health on management port `9000`. The standalone test container is named
`decaf-keycloak-test`, uses a separate Compose project of the same name, and
listens on host port `8180`.

## Logging And Errors

- Every method participates in the Decaf contextual logging flow through `logCtx(...)`.
- Errors are translated into Decaf errors at the service boundary.
- `parseError()` is intentionally protected and only used to convert foreign errors into Decaf errors.

## Notes and FAQ

- The config identifier is `id` (the realm name), not `realm`; API users require
  `apiClientId` in addition to `username`/`password`.
- The low-level services are instantiated during `initialize()`; do not bypass that step.
- `setupKeycloak(...)` assumes `adminApiUser` is present and returns the updated
  setup config; `setupOrganization(...)` creates the realm and client shape.
- Keep admin and root API credentials in the config, never in the request path.
