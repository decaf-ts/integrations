/**
 * @module integrations/tests/secret-service-registry
 * @summary Unit coverage for the hot-swappable secret provider registry.
 * @description Verifies direct registration, lazy factory resolution and
 * caching, provider enumeration, unknown-provider fail-closed behavior, and the
 * usage/credential-type/default provider resolution rules.
 */
import { it } from "@decaf-ts/for-testing";
import { jest } from "@jest/globals";
import { SecretError } from "../../../src/secrets/core/SecretErrors";
import {
  DEFAULT_SECRET_PROVIDER_BY_USAGE,
  SecretServiceRegistry,
  createSecretServiceRegistry,
  resolveSecretProviderFor,
  type SecretServiceLike,
} from "../../../src/secrets/core/SecretServiceRegistry";

function service(provider: string): SecretServiceLike & { provider: string } {
  return {
    provider,
    store: jest.fn(),
    retrieve: jest.fn(),
    delete: jest.fn(),
    exists: jest.fn(),
    rotate: jest.fn(),
  };
}

describe("SecretServiceRegistry", () => {
  it("registers, reports and resolves a provider instance", async () => {
    const registry = new SecretServiceRegistry();
    const model = service("model");

    expect(registry.has("model")).toBe(false);
    expect(registry.register(model)).toBe(registry);
    expect(registry.has("model")).toBe(true);
    await expect(registry.resolve("model")).resolves.toBe(model);
  });

  it("resolves a factory lazily exactly once and caches the instance", async () => {
    const registry = new SecretServiceRegistry();
    const created = service("aws-secrets-manager");
    const factory = jest.fn(async () => created);

    registry.registerFactory("aws-secrets-manager", factory);
    expect(factory).not.toHaveBeenCalled();
    expect(registry.has("aws-secrets-manager")).toBe(true);

    await expect(registry.resolve("aws-secrets-manager")).resolves.toBe(created);
    await expect(registry.resolve("aws-secrets-manager")).resolves.toBe(created);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("fails closed for an unregistered provider", async () => {
    const registry = new SecretServiceRegistry();

    const failure = await registry
      .resolve("hashicorp-vault")
      .catch((error) => error);

    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PROVIDER_UNREGISTERED");
  });

  it("enumerates the sorted union of registered services and factories", () => {
    const registry = createSecretServiceRegistry([
      service("model"),
      service("filesystem"),
    ]);
    registry.registerFactory("aws-secrets-manager", async () =>
      service("aws-secrets-manager")
    );

    expect(registry.providers()).toEqual([
      "aws-secrets-manager",
      "filesystem",
      "model",
    ]);
  });

  it("builds a registry from a service list", () => {
    const registry = createSecretServiceRegistry([
      service("model"),
      service("filesystem"),
    ]);

    expect(registry.has("model")).toBe(true);
    expect(registry.has("filesystem")).toBe(true);
    expect(registry.has("kubernetes")).toBe(false);
  });
});

describe("secret provider resolution", () => {
  it("defaults user credentials to model and infra to filesystem", () => {
    expect(DEFAULT_SECRET_PROVIDER_BY_USAGE).toEqual({
      user: "model",
      infra: "filesystem",
    });
    expect(resolveSecretProviderFor()).toBe("model");
    expect(resolveSecretProviderFor({ usage: "user" })).toBe("model");
    expect(resolveSecretProviderFor({ usage: "infra" })).toBe("filesystem");
  });

  it("prefers a per-credential-type override", () => {
    const overrides = { database: "aws-secrets-manager" } as const;
    expect(
      resolveSecretProviderFor({
        usage: "user",
        credentialType: "database",
        overrides,
      })
    ).toBe("aws-secrets-manager");
  });

  it("prefers an explicit default provider over the usage default", () => {
    expect(
      resolveSecretProviderFor({ usage: "user", defaultProvider: "kubernetes" })
    ).toBe("kubernetes");
  });

  it("lets a credential-type override win over the default provider", () => {
    expect(
      resolveSecretProviderFor({
        usage: "infra",
        credentialType: "database",
        overrides: { database: "aws-secrets-manager" },
        defaultProvider: "kubernetes",
      })
    ).toBe("aws-secrets-manager");
  });

  it("ignores an override for a different credential type", () => {
    expect(
      resolveSecretProviderFor({
        usage: "infra",
        credentialType: "token",
        overrides: { database: "aws-secrets-manager" },
      })
    ).toBe("filesystem");
  });
});
