# Secret Services

`@decaf-ts/integrations/secrets` provides a provider-agnostic secret API plus
backend implementations for local encrypted storage and external secret systems.

## Core API

The core layer defines the abstract [`SecretService`](../../src/secrets/core/SecretService.ts)
contract:

- `store(name, value, options?)` → `SecretReference`
- `retrieve(nameOrRef, options?)`
- `delete(nameOrRef, options?)`
- `exists(nameOrRef, options?)`
- `list(options?)`
- `metadata(nameOrRef, options?)`
- optional `rotate(nameOrRef, value, options?)`

It also exports the shared error, name, reference, serialization, environment,
and type helpers used by every provider.

## When To Use It

Use these services when you want a common secret interface while keeping
provider-specific storage details hidden.

## Providers

### Model-backed secret service

[`ModelSecretService`](../../src/secrets/model/ModelSecretService.ts) stores
encrypted payloads in a Decaf model.

- best for application-owned secret storage
- supports encrypted-at-rest payloads
- enforces `(name, version)` uniqueness — a conflicting `store`/`rotate` is rejected with a `SECRET_ALREADY_EXISTS` error (`rotate` excludes the row being updated), and name-based lookups resolve the newest `updatedAt` row deterministically
- uses the crypto helpers in [`ModelSecretCrypto`](../../src/secrets/model/ModelSecretCrypto.ts)
- imported from `@decaf-ts/integrations/secrets` (the `secrets/model` source folder is re-exported by the `./secrets` root; there is no separate `./secrets/model` package export)

### Filesystem secret service

[`FsSecretService`](../../src/secrets/fs/FsSecretService.ts) stores
AES-encrypted (`decaf.fs-secret.v1`) envelopes on disk (`0o700` root, `0o600`
files, default `.decaf/secrets`). It is configured through the `secrets.fs`
Environment slice (`rootPath`, `keySecret`, `keyId`) or an explicit boot config;
`keySecret` is mandatory, and `list`/`metadata` throw because the store is not
enumerable. It is exported from `@decaf-ts/integrations/secrets`.

### Infrastructure credential bootstrap

`InfraCredentialBootstrap` (with `createInfraCredentialBootstrap(...)` /
`createInfraCredentialBootstrapFor(provider, ...)`) wraps a store to seed
infrastructure credentials idempotently (`ensure(seeds, { overwrite?, ... })`)
and retrieve them immediately before use (`retrieve(name)`). The default
provider is the filesystem store; `DECAF_INFRA_SECRET_PROVIDER` overrides it.

```ts
import { createInfraCredentialBootstrap } from "@decaf-ts/integrations/secrets";

const infra = await createInfraCredentialBootstrap({ keySecret: "infra-master-key" });
await infra.ensure([{ name: "smtp/relay", value: { host: "...", password: "..." } }]);
const { host, password } = await infra.retrieve("smtp/relay");
```

### AWS Secrets Manager

[`AwsSecretService`](../../src/secrets/aws/AwsSecretService.ts) wraps AWS
Secrets Manager (`provider: "aws-secrets-manager"`, `region`, optional
`credentials` / `endpoint`).

### Azure Key Vault

[`AzureKeyVaultSecretService`](../../src/secrets/azure/AzureKeyVaultSecretService.ts)
wraps Azure Key Vault.

### Google Secret Manager

[`GcpSecretManagerService`](../../src/secrets/gcp/GcpSecretManagerService.ts)
wraps Google Secret Manager (`provider: "gcp-secret-manager"`, `projectId`,
optional `apiEndpoint` / `port`, `credentials`, and `allowInsecureGrpc`).

A custom `apiEndpoint` uses TLS gRPC credentials by default
(`grpc.credentials.createSsl()`), so a plaintext transport is never the default.
To point at a local plaintext emulator, opt in explicitly with
`allowInsecureGrpc: true` (or the env fallback
`SECRETS__GCP__ALLOW_INSECURE_GRPC=true`); this is for local
emulator/insecure-mode use only and must not be enabled against a real
Secret Manager endpoint. `@grpc/grpc-js` remains lazily imported only when a
custom `apiEndpoint` is configured.

### HashiCorp Vault

[`VaultSecretService`](../../src/secrets/vault/VaultSecretService.ts) wraps
Vault KV v2.

### Kubernetes

[`KubernetesSecretService`](../../src/secrets/kubernetes/KubernetesSecretService.ts)
stores secrets as native, namespaced Kubernetes `Secret` objects through the
official `@kubernetes/client-node` client.

- resolves credentials from an explicit server/token, a `kubeconfig` file,
  `KUBECONFIG`, `~/.kube/config`, or the in-cluster service account
- stores the serialized payload in the `payload` data key and keeps encoding,
  content type, tags, logical version, and ownership hints in `decaf-ts.io/*`
  annotations
- lists only secrets labeled `decaf-ts.io/managed=true`
- names must be valid lowercase Kubernetes DNS-1123 subdomains; the namespace
  defaults to the kubeconfig context namespace, then `default`, and can be
  overridden per call with `namespace`

### 1Password

[`OnePasswordSecretService`](../../src/secrets/onepassword/OnePasswordSecretService.ts)
wraps 1Password Connect / account-style access. The package also publishes the
historical typo alias `@decaf-ts/integrations/secrets/oneppassword`; prefer
`@decaf-ts/integrations/secrets/onepassword`.

## Typical Usage

The services are `ClientBasedService` instances: construct them directly and
call `boot(config)` / `initialize(config)` with an explicit configuration object
(explicit config wins over the provider Environment slice).

```ts
import { KubernetesSecretService } from "@decaf-ts/integrations/secrets/kubernetes";

const secrets = new KubernetesSecretService();
await secrets.boot({
  provider: "kubernetes",
  namespace: "payments",
  kubeconfig: process.env.KUBECONFIG,
});

await secrets.store("api-key", "secret-value", { tags: { env: "prod" } });
const current = await secrets.retrieve("api-key");
const exists = await secrets.exists("api-key");
const meta = await secrets.metadata("api-key");
await secrets.delete("api-key");
```

```ts
import { AwsSecretService } from "@decaf-ts/integrations/secrets/aws";

const aws = new AwsSecretService();
await aws.boot({ provider: "aws-secrets-manager", region: "eu-west-1" });
```

`SmtpClient`/`EmailService` style `boot(config)` merging applies: pass every
required field explicitly for environment-free boots (or use
`bootWithoutEnvironment` from `@decaf-ts/integrations/shared/http`).

## Error Handling

- Every provider translates library-specific failures into Decaf errors.
- `parseError()` is intentionally protected and only used for translation at
  the service boundary.
- Store/rotate uniqueness conflicts surface as `SECRET_ALREADY_EXISTS`.

## FAQ and known issues

- **Where do I import `ModelSecretService` and `FsSecretService`?** From
  `@decaf-ts/integrations/secrets`; there is no published `./secrets/model` or
  `./secrets/fs` subpath export in `package.json`.
- **Can I pass provider config to the constructor?** No. Construct the service,
  then call `await service.boot(config)` (or `initialize(config)`).
- **Why does `list()` throw on `FsSecretService`?** The filesystem store is
  intentionally non-enumerable; `list`/`metadata` throw.
- **Which optional peers are needed?** Only the provider you use (for example
  `@kubernetes/client-node` for Kubernetes, AWS SDK packages for AWS, Azure SDK
  packages for Key Vault, Google Cloud SDK packages for GCM).

## Notes

- Prefer the provider-specific package entry point when you only need one backend.
- Prefer the core abstractions when you need provider-agnostic application code.
