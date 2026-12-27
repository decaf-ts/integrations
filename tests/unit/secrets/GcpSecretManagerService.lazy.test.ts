/**
 * @module integrations/tests/unit/secrets/gcp-secret-lazy
 * @summary Proves GcpSecretManagerService lazily imports
 * @google-cloud/secret-manager (and @grpc/grpc-js for an emulator endpoint)
 * and supports CRUD through an in-memory fake client.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const instances: MockSecretManagerServiceClient[] = [];
const createInsecure = jest.fn(() => ({ insecure: true }));
const createSsl = jest.fn(() => ({ tls: true }));

class MockSecretManagerServiceClient {
  readonly secrets = new Map<
    string,
    { name: string; versions: Buffer[] }
  >();

  constructor(public options: Record<string, unknown>) {
    instances.push(this);
  }

  async createSecret(request: {
    parent: string;
    secretId: string;
  }): Promise<Array<{ name: string }>> {
    const fullName = `${request.parent}/secrets/${request.secretId}`;
    if (this.secrets.has(fullName)) {
      throw new Error(`Secret ${request.secretId} already exists`);
    }
    this.secrets.set(fullName, { name: fullName, versions: [] });
    return [{ name: fullName }];
  }

  async getSecret(request: {
    name: string;
  }): Promise<Array<{ name: string }>> {
    const secret = this.secrets.get(request.name);
    if (!secret) {
      const error = new Error("not found") as Error & { code?: number };
      error.code = 5;
      throw error;
    }
    return [{ name: secret.name }];
  }

  async addSecretVersion(request: {
    parent: string;
    payload: { data: Buffer };
  }): Promise<Array<{ name: string }>> {
    const secret = this.secrets.get(request.parent);
    if (!secret) throw new Error("Secret not found");
    secret.versions.push(Buffer.from(request.payload.data));
    return [
      { name: `${request.parent}/versions/${secret.versions.length}` },
    ];
  }

  async accessSecretVersion(request: {
    name: string;
  }): Promise<Array<{ payload: { data: Buffer } }>> {
    const secretPath = request.name.replace(/\/versions\/latest$/, "");
    const secret = this.secrets.get(secretPath);
    const latest = secret?.versions[secret.versions.length - 1];
    if (!latest) {
      const error = new Error("not found") as Error & { code?: number };
      error.code = 5;
      throw error;
    }
    return [{ payload: { data: latest } }];
  }

  async deleteSecret(request: { name: string }): Promise<void> {
    if (!this.secrets.delete(request.name)) {
      const error = new Error("not found") as Error & { code?: number };
      error.code = 5;
      throw error;
    }
  }

  async listSecrets(): Promise<Array<Array<{ name: string }>>> {
    return [[...this.secrets.values()].map((secret) => ({ name: secret.name }))];
  }
}

jest.unstable_mockModule("@google-cloud/secret-manager", () => ({
  SecretManagerServiceClient: MockSecretManagerServiceClient,
}));

jest.unstable_mockModule("@grpc/grpc-js", () => ({
  credentials: { createInsecure, createSsl },
}));

type GcpMod =
  typeof import("../../../src/secrets/gcp/GcpSecretManagerService");
let GcpSecretManagerService: GcpMod["GcpSecretManagerService"];

beforeAll(async () => {
  ({ GcpSecretManagerService } = await import(
    "../../../src/secrets/gcp/GcpSecretManagerService"
  ));
});

beforeEach(() => {
  instances.length = 0;
  createInsecure.mockClear();
  createSsl.mockClear();
});

describe("GcpSecretManagerService lazy SDK loading", () => {
  it("initializes the client lazily and supports full CRUD", async () => {
    const service = new GcpSecretManagerService();
    await service.initialize({
      provider: "gcp-secret-manager",
      projectId: "unit-project",
    });

    expect(instances).toHaveLength(1);
    expect(instances[0].options).toMatchObject({ projectId: "unit-project" });
    expect(createInsecure).not.toHaveBeenCalled();
    expect(createSsl).not.toHaveBeenCalled();

    const reference = await service.store("app-credentials", {
      username: "u1",
    });
    expect(reference).toMatchObject({
      provider: "gcp-secret-manager",
      name: "app-credentials",
      version: "1",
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
      provider: "gcp-secret-manager",
      name: "app-credentials",
    });

    const listed = await service.list();
    expect(listed.map((entry) => entry.name)).toContain("app-credentials");

    await service.delete("app-credentials");
    await expect(service.exists("app-credentials")).resolves.toBe(false);
  });

  it("requires TLS credentials by default for a custom endpoint", async () => {
    const service = new GcpSecretManagerService();
    await service.initialize({
      provider: "gcp-secret-manager",
      projectId: "unit-project",
      apiEndpoint: "secretmanager.example.com",
      port: 443,
    });

    expect(createSsl).toHaveBeenCalledTimes(1);
    expect(createInsecure).not.toHaveBeenCalled();
    expect(instances[0].options).toMatchObject({
      projectId: "unit-project",
      apiEndpoint: "secretmanager.example.com",
      port: 443,
      sslCreds: { tls: true },
    });
  });

  it("does not select insecure credentials when the opt-in is false", async () => {
    const service = new GcpSecretManagerService();
    await service.initialize({
      provider: "gcp-secret-manager",
      projectId: "unit-project",
      apiEndpoint: "localhost",
      port: 9091,
      allowInsecureGrpc: false,
    });

    expect(createSsl).toHaveBeenCalledTimes(1);
    expect(createInsecure).not.toHaveBeenCalled();
    expect(instances[0].options).toMatchObject({
      sslCreds: { tls: true },
    });
  });

  it("uses insecure credentials only with an explicit opt-in", async () => {
    const service = new GcpSecretManagerService();
    await service.initialize({
      provider: "gcp-secret-manager",
      projectId: "unit-project",
      apiEndpoint: "localhost",
      port: 9091,
      allowInsecureGrpc: true,
    });

    expect(createInsecure).toHaveBeenCalledTimes(1);
    expect(createSsl).not.toHaveBeenCalled();
    expect(instances[0].options).toMatchObject({
      projectId: "unit-project",
      apiEndpoint: "localhost",
      port: 9091,
      sslCreds: { insecure: true },
    });
  });

  it("does not select insecure credentials for a non-boolean truthy opt-in", async () => {
    const service = new GcpSecretManagerService();
    await service.initialize({
      provider: "gcp-secret-manager",
      projectId: "unit-project",
      apiEndpoint: "localhost",
      allowInsecureGrpc: "true" as unknown as boolean,
    });

    expect(createSsl).toHaveBeenCalledTimes(1);
    expect(createInsecure).not.toHaveBeenCalled();
    expect(instances[0].options).toMatchObject({
      sslCreds: { tls: true },
    });
  });
});
