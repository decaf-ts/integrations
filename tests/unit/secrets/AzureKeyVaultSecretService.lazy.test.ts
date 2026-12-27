/**
 * @module integrations/tests/unit/secrets/azure-secret-lazy
 * @summary Proves AzureKeyVaultSecretService lazily imports
 * @azure/keyvault-secrets and @azure/identity and works through a fake client.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const instances: MockSecretClient[] = [];
let defaultCredentialInstances = 0;

class MockSecretClient {
  readonly secrets = new Map<
    string,
    { value: string; version: string; id: string }
  >();

  constructor(
    public vaultUrl: string,
    public credential: unknown
  ) {
    instances.push(this);
  }

  private properties(name: string, secret: { version: string; id: string }) {
    return {
      version: secret.version,
      id: secret.id,
      notBefore: new Date("2026-01-01T00:00:00Z"),
      expiresOn: new Date("2026-01-02T00:00:00Z"),
      enabled: true,
    };
  }

  async setSecret(name: string, value: string) {
    const version = `v${this.secrets.size + 1}`;
    const secret = {
      value,
      version,
      id: `${this.vaultUrl}/secrets/${name}/${version}`,
    };
    this.secrets.set(name, secret);
    return {
      name,
      value,
      properties: this.properties(name, secret),
    };
  }

  async getSecret(name: string) {
    const secret = this.secrets.get(name);
    if (!secret) throw new Error(`Secret "${name}" not found (404)`);
    return {
      name,
      value: secret.value,
      properties: this.properties(name, secret),
    };
  }

  async beginDeleteSecret(name: string) {
    if (!this.secrets.delete(name)) throw new Error("Secret not found");
    return { name };
  }

  async *listPropertiesOfSecrets() {
    for (const [name, secret] of this.secrets) {
      yield { name, ...this.properties(name, secret) };
    }
  }
}

class MockDefaultAzureCredential {
  readonly kind = "default-azure-credential";
  constructor() {
    defaultCredentialInstances += 1;
  }
}

jest.unstable_mockModule("@azure/keyvault-secrets", () => ({
  SecretClient: MockSecretClient,
}));

jest.unstable_mockModule("@azure/identity", () => ({
  DefaultAzureCredential: MockDefaultAzureCredential,
}));

type AzureMod =
  typeof import("../../../src/secrets/azure/AzureKeyVaultSecretService");
let AzureKeyVaultSecretService: AzureMod["AzureKeyVaultSecretService"];

beforeAll(async () => {
  ({ AzureKeyVaultSecretService } = await import(
    "../../../src/secrets/azure/AzureKeyVaultSecretService"
  ));
});

beforeEach(() => {
  instances.length = 0;
  defaultCredentialInstances = 0;
});

describe("AzureKeyVaultSecretService lazy SDK loading", () => {
  it("accepts an injected credential and supports full CRUD", async () => {
    const credential = { getToken: async () => null };
    const service = new AzureKeyVaultSecretService();
    await service.initialize({
      provider: "azure-key-vault",
      vaultUrl: "https://vault.example",
      credentials: credential,
    });

    expect(instances).toHaveLength(1);
    expect(instances[0].vaultUrl).toBe("https://vault.example");
    expect(instances[0].credential).toBe(credential);
    expect(defaultCredentialInstances).toBe(0);

    const reference = await service.store("app-credentials", "secret-value");
    expect(reference).toMatchObject({
      provider: "azure-key-vault",
      name: "app-credentials",
      version: "v1",
    });

    await expect(service.retrieve("app-credentials")).resolves.toBe(
      "secret-value"
    );
    await expect(service.exists("app-credentials")).resolves.toBe(true);
    await expect(service.exists("missing-secret")).resolves.toBe(false);
    await expect(service.metadata("app-credentials")).resolves.toMatchObject({
      provider: "azure-key-vault",
      name: "app-credentials",
    });
    await expect(service.metadata("missing-secret")).resolves.toBeUndefined();

    const listed = await service.list();
    expect(listed.map((entry) => entry.name)).toContain("app-credentials");

    await service.delete("app-credentials");
    await expect(service.exists("app-credentials")).resolves.toBe(false);
  });

  it("falls back to DefaultAzureCredential from @azure/identity", async () => {
    const service = new AzureKeyVaultSecretService();
    await service.initialize({
      provider: "azure-key-vault",
      vaultUrl: "https://vault.example",
    });

    expect(defaultCredentialInstances).toBe(1);
    expect(
      (instances[0].credential as { kind?: string } | undefined)?.kind
    ).toBe("default-azure-credential");
  });
});
