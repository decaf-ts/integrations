# Nest Integration Helpers

`@decaf-ts/integrations/nest` exposes the framework-lean auth glue that lets
Decaf auth handlers run inside a Nest-style application boundary.

## What It Provides

- [`KeycloakAuthHandler`](../../src/nest/keycloakAuthHandler.ts): extends
  `AuthHandler` from `@decaf-ts/for-http/server`; decodes the Keycloak JWT and
  extracts `user`, `organization`, and regular roles, then verifies the token
  through the injected `JwtService` before binding the verified claims.
- [`KeycloakNamespaceAuthHandler`](../../src/nest/keycloakAuthHandler.ts):
  subclass of `KeycloakAuthHandler` that also extracts namespace scopes into
  `namespaces`.
- [`namespace`](../../src/nest/decorators.ts): model decorator storing required
  namespace strings under the `"auth-namespace"` metadata key (`AUTH_NAMESPACE_KEY`).
- [`KeycloakModule`](../../src/nest/keycloakModule.ts) and `AuthModule` (an
  alias subclass): hold a handler; `KeycloakModule.create(options?)` creates one
  backed by `KeycloakNamespaceAuthHandler`. `options.logAccess` enables OCSF-style
  action logs for auth attempts/session boundaries.
- Helpers in [`utils`](../../src/nest/utils.ts): `extractKeycloakRoles`,
  `extractKeycloakNamespaces`, `getRealmFromIssuer`, `getClientRoles`, and the
  `DECAF_ADAPTER_OPTIONS` symbol.

## When To Use It

Use these helpers when you need:

- to extract a user identity and roles from a Keycloak access token
- to verify JWT signatures through the Decaf `JwtService` (`@decaf-ts/crypto`)
- to reuse the same auth/role/namespace handling across HTTP handlers and Nest modules
- to attach namespace scope requirements to models with `namespace(...)`

## Typical Usage

```ts
import {
  KeycloakAuthHandler,
  KeycloakModule,
  KeycloakNamespaceAuthHandler,
  namespace,
} from "@decaf-ts/integrations/nest";
```

### `KeycloakAuthHandler`

The handler is a Decaf `AuthHandler`; it is wired through Decaf service
injection, which supplies the `@service("jwt")` `JwtService`. There is no
constructor config object. `KeycloakAuthHandler` reads the token from the
`x-auth-request-access-token` or `authorization` header (stripping a leading
`Bearer `), allows `/public/*` routes without a token, decodes the payload for
early metadata, and then verifies it via `JwtService.decodeAuthToken(...)` in
`validateAuth` (overwriting the decode-only `user`, `organization`, and `roles`
with verified claims). If the `JwtService` is not injected it throws a Decaf
`InternalError`.

`KeycloakAuthData` extends `AuthData` with:

| Field | Type | Description |
|---|---|---|
| `user` | `string` | `email` or `preferred_username` claim |
| `organization` | `string` | `aud` / `azp` claim, falling back to the realm from `iss` |
| `roles` | `string[]` | Regular Keycloak realm/client roles (roles prefixed `namespace:` are excluded) |
| `token` | `string` | Raw JWT extracted from the request; empty for public routes |
| `isPublic` | `boolean` | Whether the request targets a `/public/*` route |
| `namespaces` | `string[]` | Populated by `KeycloakNamespaceAuthHandler` from `namespaces`, `namespace`, and `namespace:`-prefixed roles |

### `KeycloakNamespaceAuthHandler`

Use this subclass when you also want namespace scopes extracted and bound:

```ts
const module = KeycloakModule.create({ logAccess: true });
// module.authHandler is a KeycloakNamespaceAuthHandler
```

### `namespace(...)` decorator

```ts
@namespace(["acme.engineering.admin"])
class ReportExportNode {}
```

The decorator stores the namespace strings under `"auth-namespace"` for auth
handlers and the as-graph manifest to enforce.

### Helper utilities

- `extractKeycloakRoles(payload)` returns realm/client roles, excluding
  `namespace:`-prefixed roles.
- `extractKeycloakNamespaces(payload)` reads the `namespaces` and `namespace`
  claims plus `namespace:`-prefixed roles.
- `getClientRoles(payload, excluded = ["account"])` returns roles from
  `resource_access` only (no realm roles).
- `getRealmFromIssuer(jwt)` parses the `/realms/<realm>` segment from `iss`.
- `getClientRoles` is also re-exported from the handler module.

## Notes

- The helpers are intentionally framework-lean; they translate authentication
  concerns into Decaf-friendly request context objects.
- Authentication relies on the Decaf `JwtService`; verify tokens in real
  environments rather than decoding without verification.
- `KeycloakAuthHandler` itself does not extract namespaces; use
  `KeycloakNamespaceAuthHandler` or call `extractKeycloakNamespaces` yourself.
