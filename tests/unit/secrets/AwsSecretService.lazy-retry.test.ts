/**
 * @module integrations/tests/unit/secrets/aws-secret-lazy-retry
 * @summary Proves a transient dynamic-import rejection of
 * `@aws-sdk/client-secrets-manager` is not cached permanently on the service
 * instance and a later initialize retries the import.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let attempts = 0;
const clients: Array<{ config: Record<string, unknown> }> = [];

class FakeSecretsManagerClient {
  constructor(public config: Record<string, unknown>) {
    clients.push(this);
  }

  async send(): Promise<Record<string, unknown>> {
    return {};
  }
}

jest.unstable_mockModule("@aws-sdk/client-secrets-manager", () => {
  attempts += 1;
  if (attempts === 1) {
    throw new Error("transient aws sdk import failure");
  }
  return {
    SecretsManagerClient: FakeSecretsManagerClient,
    CreateSecretCommand: class {},
    PutSecretValueCommand: class {},
    GetSecretValueCommand: class {},
    DescribeSecretCommand: class {},
    DeleteSecretCommand: class {},
    ListSecretsCommand: class {},
  };
});

type AwsMod = typeof import("../../../src/secrets/aws/AwsSecretService");
let AwsSecretService: AwsMod["AwsSecretService"];

beforeAll(async () => {
  ({ AwsSecretService } = await import(
    "../../../src/secrets/aws/AwsSecretService"
  ));
});

beforeEach(() => {
  attempts = 0;
  clients.length = 0;
});

describe("AwsSecretService lazy SDK load retry", () => {
  it("retries a transient dynamic import rejection on the same instance", async () => {
    const service = new AwsSecretService();
    const config = {
      provider: "aws-secrets-manager" as const,
      region: "eu-west-1",
      endpoint: "http://localhost:4566",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    };

    await expect(service.initialize(config)).rejects.toThrow(
      "transient aws sdk import failure"
    );
    expect(attempts).toBe(1);
    expect(clients).toHaveLength(0);

    const result = await service.initialize(config);
    expect(attempts).toBe(2);
    expect(clients).toHaveLength(1);
    expect(result.client).toBe(clients[0]);
    expect(result.config).toMatchObject({ region: "eu-west-1" });
  });
});
