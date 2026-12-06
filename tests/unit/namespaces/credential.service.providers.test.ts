/**
 * @module integrations/tests/credential-service-providers
 * @summary Unit coverage for provider selection in {@link CredentialService}.
 * @description Verifies that a credential's provider is routed through the
 * hot-swappable {@link SecretServiceRegistry}, that the provider is persisted,
 * that external providers are gated, and that the model provider still uses the
 * injected model-backed secret store.
 */
import { it } from "@decaf-ts/for-testing";
import { NotFoundError, ValidationError } from "@decaf-ts/db-decorators";
import { CredentialService } from "../../../src/namespaces/services/credential.service";
import { Credential } from "../../../src/namespaces/models/credential.model";
import { CredentialProvider } from "../../../src/namespaces/types";
import {
  SecretPayload,
  SecretReference,
} from "../../../src/secrets/core";
import { SecretServiceRegistry } from "../../../src/secrets/core/SecretServiceRegistry";

interface StoreCall {
  name: string;
  value: SecretPayload;
  options: any;
  args: unknown[];
}

class FakeSecretStore {
  readonly calls: StoreCall[] = [];
  readonly rotateCalls: StoreCall[] = [];
  readonly deleteCalls: Array<{ name: string; options: any; args: unknown[] }> =
    [];

  constructor(readonly provider: string) {}

  async store(
    name: string,
    value: SecretPayload,
    options: any = {},
    ...args: unknown[]
  ): Promise<SecretReference> {
    this.calls.push({ name, value, options, args });
    return { provider: this.provider as any, name };
  }

  async rotate(
    name: string,
    value: SecretPayload,
    options: any = {},
    ...args: unknown[]
  ): Promise<SecretReference> {
    this.rotateCalls.push({ name, value, options, args });
    return { provider: this.provider as any, name, version: options.newVersion };
  }

  async delete(
    nameOrRef: string | SecretReference,
    options: any = {},
    ...args: unknown[]
  ): Promise<void> {
    this.deleteCalls.push({
      name: typeof nameOrRef === "string" ? nameOrRef : nameOrRef.name,
      options,
      args,
    });
  }

  async exists(): Promise<boolean> {
    return false;
  }
}

const noopLogger = {
  for() {
    return this;
  },
  verbose() {},
  info() {},
  warn() {},
  error() {},
  debug() {},
  action() {},
};

class FakeCredentialRepository {
  readonly rows = new Map<string, Credential>();

  readonly class = Credential;
  readonly _overrides = {};
  readonly _adapter = {
    logCtx: (args: unknown[]) => {
      const ctxArgs = args.filter((arg) => typeof arg !== "undefined");
      return {
        log: noopLogger,
        ctxArgs,
        for: () => ({ log: noopLogger, ctxArgs }),
      };
    },
  };

  seed(row: Credential): Credential {
    this.rows.set(row.id, row);
    return row;
  }

  async create(model: Partial<Credential>): Promise<Credential> {
    const row = Object.assign({}, model, {
      id: (model as Credential).id ?? "credential-id",
    }) as Credential;
    this.rows.set(row.id, row);
    return row;
  }

  async read(id: string): Promise<Credential> {
    const row = this.rows.get(id);
    if (!row) throw new NotFoundError(`Credential ${id} not found`);
    return row;
  }

  async update(model: Credential): Promise<Credential> {
    this.rows.set(model.id, model);
    return model;
  }

  async delete(id: string): Promise<Credential> {
    const row = this.rows.get(id);
    if (!row) throw new NotFoundError(`Credential ${id} not found`);
    this.rows.delete(id);
    return row;
  }

  select(): { execute: () => Promise<Credential[]> } {
    return { execute: async () => Array.from(this.rows.values()) };
  }
}

function credentialRow(overrides: Partial<Credential> = {}): Credential {
  return Object.assign(new Credential(), {
    id: "credential-1",
    tenant: "tenant-1",
    name: "database",
    credentialType: "password",
    secretName: "credential-secret",
    provider: CredentialProvider.Model,
    enabled: true,
    ...overrides,
  });
}

interface HarnessOptions {
  registry?: SecretServiceRegistry;
  allowExternalProviders?: boolean;
  modelStore?: FakeSecretStore;
}

function harness(options: HarnessOptions = {}) {
  const modelStore = options.modelStore ?? new FakeSecretStore("model");
  const repository = new FakeCredentialRepository();
  const service = new CredentialService({
    secretService: modelStore as any,
    repository: repository as any,
    secretServices: options.registry,
    allowExternalProviders: options.allowExternalProviders,
  });
  return { service, repository, modelStore };
}

describe("CredentialService provider selection", () => {
  it("routes an external provider through the registry and persists it", async () => {
    const aws = new FakeSecretStore("aws-secrets-manager");
    const registry = new SecretServiceRegistry().register(aws as any);
    const { service, modelStore } = harness({
      registry,
      allowExternalProviders: true,
    });

    const created = await service.createCredential({
      tenantId: "tenant-1",
      name: "aws-token",
      credentialType: "api-token",
      secret: { token: "s3cr3t" },
      provider: CredentialProvider.AwsSecretsManager,
    });

    expect(modelStore.calls).toHaveLength(0);
    expect(aws.calls).toHaveLength(1);
    expect(aws.calls[0].options.aad).toBe(
      "credential:tenant-1:api-token:aws-token"
    );
    expect(created.provider).toBe(CredentialProvider.AwsSecretsManager);
  });

  it("fails when the provider is not registered", async () => {
    const { service } = harness({
      registry: new SecretServiceRegistry(),
      allowExternalProviders: true,
    });

    await expect(
      service.createCredential({
        tenantId: "tenant-1",
        name: "vault-token",
        credentialType: "api-token",
        secret: "value",
        provider: CredentialProvider.HashicorpVault,
      })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects external providers when they are not allowed", async () => {
    const registry = new SecretServiceRegistry().register(
      new FakeSecretStore("aws-secrets-manager") as any
    );
    const { service } = harness({
      registry,
      allowExternalProviders: false,
    });

    await expect(
      service.createCredential({
        tenantId: "tenant-1",
        name: "aws-token",
        credentialType: "api-token",
        secret: "value",
        provider: CredentialProvider.AwsSecretsManager,
      })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects a registry service whose provider does not match", async () => {
    const registry = new SecretServiceRegistry().registerFactory(
      "aws-secrets-manager",
      async () => new FakeSecretStore("filesystem") as any
    );
    const { service } = harness({
      registry,
      allowExternalProviders: true,
    });

    await expect(
      service.createCredential({
        tenantId: "tenant-1",
        name: "aws-token",
        credentialType: "api-token",
        secret: "value",
        provider: CredentialProvider.AwsSecretsManager,
      })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("keeps using the injected model store for model credentials", async () => {
    const { service, modelStore } = harness();

    const created = await service.createCredential({
      tenantId: "tenant-1",
      name: "database",
      credentialType: "password",
      secret: "plaintext",
    });

    expect(modelStore.calls).toHaveLength(1);
    expect(created.provider).toBe(CredentialProvider.Model);
  });

  it("deletes the secret through the credential's persisted provider", async () => {
    const aws = new FakeSecretStore("aws-secrets-manager");
    const registry = new SecretServiceRegistry().register(aws as any);
    const { service, repository } = harness({
      registry,
      allowExternalProviders: true,
    });
    repository.seed(
      credentialRow({
        provider: CredentialProvider.AwsSecretsManager,
        secretName: "aws-secret",
      })
    );

    await service.deleteCredential("credential-1");

    expect(aws.deleteCalls).toHaveLength(1);
    expect(aws.deleteCalls[0]).toMatchObject({
      name: "aws-secret",
      options: { force: true },
    });
  });

  it("rotates the secret through the credential's persisted provider", async () => {
    const aws = new FakeSecretStore("aws-secrets-manager");
    const registry = new SecretServiceRegistry().register(aws as any);
    const { service, repository, modelStore } = harness({
      registry,
      allowExternalProviders: true,
    });
    repository.seed(
      credentialRow({
        provider: CredentialProvider.AwsSecretsManager,
        secretName: "aws-secret",
        credentialType: "api-token",
        name: "aws-token",
      })
    );

    await service.rotateCredential({
      credentialId: "credential-1",
      secret: "rotated",
      version: "v2",
    });

    expect(modelStore.rotateCalls).toHaveLength(0);
    expect(aws.rotateCalls).toHaveLength(1);
    expect(aws.rotateCalls[0].options).toMatchObject({
      newVersion: "v2",
      aad: "credential:tenant-1:api-token:aws-token",
    });
  });
});
