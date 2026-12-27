/**
 * @module integrations/tests/unit/secrets/aws-secret-lazy
 * @summary Proves AwsSecretService lazily imports @aws-sdk/client-secrets-manager
 * at initialize/operation time and that the CRUD path works through a fake
 * SecretsManagerClient without any network access.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const instances: MockSecretsManagerClient[] = [];
const secretStore = new Map<string, string>();

class CreateSecretCommand {
  readonly kind = "CreateSecret";
  constructor(public input: any) {}
}
class PutSecretValueCommand {
  readonly kind = "PutSecretValue";
  constructor(public input: any) {}
}
class GetSecretValueCommand {
  readonly kind = "GetSecretValue";
  constructor(public input: any) {}
}
class DescribeSecretCommand {
  readonly kind = "DescribeSecret";
  constructor(public input: any) {}
}
class DeleteSecretCommand {
  readonly kind = "DeleteSecret";
  constructor(public input: any) {}
}
class ListSecretsCommand {
  readonly kind = "ListSecrets";
  constructor(public input: any) {}
}

function notFoundError(message = "Secret not found"): Error & { name: string } {
  const error = new Error(message) as Error & { name: string };
  error.name = "ResourceNotFoundException";
  return error;
}

class MockSecretsManagerClient {
  constructor(public config: Record<string, unknown>) {
    instances.push(this);
  }

  async send(command: {
    kind: string;
    input: Record<string, any>;
  }): Promise<Record<string, any>> {
    switch (command.kind) {
      case "CreateSecret": {
        if (secretStore.has(command.input.Name)) {
          const error = new Error("already exists") as Error & { name: string };
          error.name = "ResourceExistsException";
          throw error;
        }
        secretStore.set(command.input.Name, command.input.SecretString);
        return { Name: command.input.Name };
      }
      case "PutSecretValue": {
        secretStore.set(command.input.SecretId, command.input.SecretString);
        return { Name: command.input.SecretId };
      }
      case "GetSecretValue": {
        if (!secretStore.has(command.input.SecretId)) throw notFoundError();
        return { SecretString: secretStore.get(command.input.SecretId) };
      }
      case "DescribeSecret": {
        if (!secretStore.has(command.input.SecretId)) throw notFoundError();
        return {
          Name: command.input.SecretId,
          CreatedDate: new Date("2026-01-01T00:00:00Z"),
          LastChangedDate: new Date("2026-01-02T00:00:00Z"),
          Tags: [{ Key: "env", Value: "test" }],
        };
      }
      case "DeleteSecret": {
        secretStore.delete(command.input.SecretId);
        return {};
      }
      case "ListSecrets": {
        return {
          SecretList: [...secretStore.keys()].map((name) => ({
            Name: name,
            CreatedDate: new Date("2026-01-01T00:00:00Z"),
            LastChangedDate: new Date("2026-01-02T00:00:00Z"),
            Tags: [{ Key: "env", Value: "test" }],
          })),
          NextToken: undefined,
        };
      }
      default:
        throw new Error(`Unexpected command ${command.kind}`);
    }
  }
}

jest.unstable_mockModule("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: MockSecretsManagerClient,
  CreateSecretCommand,
  PutSecretValueCommand,
  GetSecretValueCommand,
  DescribeSecretCommand,
  DeleteSecretCommand,
  ListSecretsCommand,
}));

type AwsMod = typeof import("../../../src/secrets/aws/AwsSecretService");
let AwsSecretService: AwsMod["AwsSecretService"];

beforeAll(async () => {
  ({ AwsSecretService } = await import(
    "../../../src/secrets/aws/AwsSecretService"
  ));
});

beforeEach(() => {
  secretStore.clear();
  instances.length = 0;
});

describe("AwsSecretService lazy SDK loading", () => {
  it("initializes the SDK client lazily and supports full CRUD", async () => {
    const service = new AwsSecretService();
    await service.initialize({
      provider: "aws-secrets-manager",
      region: "eu-west-1",
      endpoint: "http://localhost:4566",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });

    expect(instances).toHaveLength(1);
    expect(instances[0].config).toMatchObject({
      region: "eu-west-1",
      endpoint: "http://localhost:4566",
    });

    const reference = await service.store("app-credentials", {
      username: "u1",
    });
    expect(reference).toMatchObject({
      provider: "aws-secrets-manager",
      name: "app-credentials",
    });
    await expect(service.retrieve("app-credentials")).resolves.toEqual({
      username: "u1",
    });
    await service.store("app-credentials", { username: "u2" });
    await expect(service.retrieve("app-credentials")).resolves.toEqual({
      username: "u2",
    });

    await expect(service.exists("app-credentials")).resolves.toBe(true);
    await expect(service.exists("missing-secret")).resolves.toBe(false);

    await expect(service.metadata("app-credentials")).resolves.toMatchObject({
      provider: "aws-secrets-manager",
      name: "app-credentials",
      tags: { env: "test" },
    });
    await expect(service.metadata("missing-secret")).resolves.toBeUndefined();

    const listed = await service.list();
    expect(listed.map((entry) => entry.name)).toContain("app-credentials");

    await service.delete("app-credentials");
    await expect(service.exists("app-credentials")).resolves.toBe(false);
  });
});
