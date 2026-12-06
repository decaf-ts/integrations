/**
 * @module integrations/tests/infra-credential-bootstrap-provider
 * @summary Unit coverage for infra secret provider selection.
 * @description Verifies the default filesystem provider, environment and explicit
 * provider overrides, the lazy AWS factory (stubbed boot; no live AWS), bootstrap
 * wiring for a chosen provider, and the unsupported-provider guard.
 */
import { it } from "@decaf-ts/for-testing";
import { jest } from "@jest/globals";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_INFRA_SECRET_PROVIDER,
  INFRA_SECRET_PROVIDER_ENV,
  InfraCredentialBootstrap,
  createInfraCredentialBootstrapFor,
  createInfraSecretService,
  resolveInfraSecretProvider,
} from "../../../src/secrets/InfraCredentialBootstrap";
import { FsSecretService } from "../../../src/secrets/fs/FsSecretService";
import { AwsSecretService } from "../../../src/secrets/aws/AwsSecretService";

describe("infra secret provider selection", () => {
  let root: string;
  let previousEnv: string | undefined;

  const fsConfig = () => ({
    provider: "filesystem" as const,
    rootPath: root,
    keySecret: "infra-provider-key",
    keyId: "infra-provider-id",
  });

  beforeAll(async () => {
    root = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "decaf-infra-provider-")),
      "store"
    );
  });

  afterAll(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  beforeEach(() => {
    previousEnv = process.env[INFRA_SECRET_PROVIDER_ENV];
    delete process.env[INFRA_SECRET_PROVIDER_ENV];
  });

  afterEach(() => {
    if (previousEnv === undefined) {
      delete process.env[INFRA_SECRET_PROVIDER_ENV];
    } else {
      process.env[INFRA_SECRET_PROVIDER_ENV] = previousEnv;
    }
    jest.restoreAllMocks();
  });

  it("defaults to the filesystem provider", () => {
    expect(DEFAULT_INFRA_SECRET_PROVIDER).toBe("filesystem");
    expect(resolveInfraSecretProvider()).toBe("filesystem");
  });

  it("honors the environment override", () => {
    process.env[INFRA_SECRET_PROVIDER_ENV] = "kubernetes";
    expect(resolveInfraSecretProvider()).toBe("kubernetes");
  });

  it("lets an explicit override win over the environment", () => {
    process.env[INFRA_SECRET_PROVIDER_ENV] = "kubernetes";
    expect(resolveInfraSecretProvider("aws-secrets-manager")).toBe(
      "aws-secrets-manager"
    );
  });

  it("creates the default filesystem service", async () => {
    const service = await createInfraSecretService("filesystem", fsConfig());
    expect(service).toBeInstanceOf(FsSecretService);
    expect(service.provider).toBe("filesystem");
  });

  it("resolves the AWS service through the lazy import (boot stubbed; no live AWS)", async () => {
    const boot = jest
      .spyOn(AwsSecretService.prototype, "boot")
      .mockResolvedValue(undefined as any);

    const service = await createInfraSecretService("aws-secrets-manager", {
      provider: "aws-secrets-manager",
      region: "us-east-1",
    });

    expect(service).toBeInstanceOf(AwsSecretService);
    expect(service.provider).toBe("aws-secrets-manager");
    expect(boot).toHaveBeenCalledTimes(1);
  });

  it("wraps the selected provider in an infra credential bootstrap", async () => {
    const bootstrap = await createInfraCredentialBootstrapFor(
      "filesystem",
      fsConfig()
    );
    expect(bootstrap).toBeInstanceOf(InfraCredentialBootstrap);
    expect(bootstrap.service).toBeInstanceOf(FsSecretService);
    expect(bootstrap.service.provider).toBe("filesystem");
  });

  it("rejects an unsupported provider", async () => {
    await expect(
      createInfraSecretService("smtp" as any, fsConfig())
    ).rejects.toThrow(/unsupported infrastructure secret provider/i);
  });
});
