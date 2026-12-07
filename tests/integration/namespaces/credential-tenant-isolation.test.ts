/**
 * @module integrations/tests/credential-tenant-isolation
 * @summary Cross-tenant isolation regression coverage for {@link CredentialService} on RAM.
 * @description Creates credentials for two tenants and proves `listCredentials`
 * is tenant-scoped (and rejects a blank tenant), and that rotating or deleting
 * one tenant's credential never touches another tenant's secret value. This is
 * the F-4 regression companion to the model-secret tenant-isolation test.
 */
import { it } from "@decaf-ts/for-testing";
import { Adapter, Repository } from "@decaf-ts/core";
import { RamAdapter, RamFlavour } from "@decaf-ts/core/ram";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError, ValidationError } from "@decaf-ts/db-decorators";
import { CredentialService } from "../../../src/namespaces/services/credential.service";
import { Credential } from "../../../src/namespaces/models/credential.model";
import { Tenant } from "../../../src/namespaces/models/tenant.model";
import { IsolationTier } from "../../../src/namespaces/types";
import { ModelSecretService } from "../../../src/secrets/model/ModelSecretService";
import { Secret } from "../../../src/secrets/model/Secret";

RamAdapter.decoration();
Adapter.setCurrent(RamFlavour);
Model.setBuilder(Model.fromModel);

describe("CredentialService tenant isolation (RAM, non-RLS)", () => {
  let ram: RamAdapter;
  let tenantA: Tenant;
  let tenantB: Tenant;
  let tenantRepository: Repository<Tenant, any>;
  let credentialRepository: Repository<Credential, any>;
  let secretRepository: Repository<Secret, any>;
  let secretService: ModelSecretService;
  let service: CredentialService;

  beforeAll(async () => {
    ram = new RamAdapter();
    await ram.initialize();

    tenantRepository = Repository.forModel<Tenant, Repository<Tenant, any>>(
      Tenant
    );
    tenantA = await tenantRepository.create(
      new Tenant({
        slug: "tenant-a",
        name: "Tenant A",
        isolationTier: IsolationTier.Pooled,
      })
    );
    tenantB = await tenantRepository.create(
      new Tenant({
        slug: "tenant-b",
        name: "Tenant B",
        isolationTier: IsolationTier.Pooled,
      })
    );

    credentialRepository = Repository.forModel<
      Credential,
      Repository<Credential, any>
    >(Credential);
    secretRepository = Repository.forModel<Secret, Repository<Secret, any>>(
      Secret
    );
    secretService = new ModelSecretService();
    await secretService.boot(
      { provider: "model", keySecret: "credential-tenant-key", keyId: "k1" },
      secretRepository
    );
    service = new CredentialService({
      secretService,
      repository: credentialRepository,
    });
  });

  afterAll(async () => {
    await ram.shutdown();
  });

  it("lists only the requesting tenant's credentials", async () => {
    const createdA = await service.createCredential({
      tenantId: tenantA.id,
      name: "tenant-a-credential",
      credentialType: "password",
      secret: "tenant-a-secret",
    });
    const createdB = await service.createCredential({
      tenantId: tenantB.id,
      name: "tenant-b-credential",
      credentialType: "password",
      secret: "tenant-b-secret",
    });

    const listA = await service.listCredentials(tenantA.id);
    const listB = await service.listCredentials(tenantB.id);

    expect(listA.map((entry) => entry.id)).toEqual([createdA.id]);
    expect(listB.map((entry) => entry.id)).toEqual([createdB.id]);
    expect(listA.every((entry) => entry.tenantId === tenantA.id)).toBe(true);
    expect(listB.every((entry) => entry.tenantId === tenantB.id)).toBe(true);
  });

  it("rejects a blank tenant when listing credentials", async () => {
    await expect(service.listCredentials("")).rejects.toBeInstanceOf(
      ValidationError
    );
  });

  it("does not touch another tenant's secret when rotating a credential", async () => {
    const createdA = await service.createCredential({
      tenantId: tenantA.id,
      name: "rotate-credential-a",
      credentialType: "password",
      secret: "tenant-a-v1",
    });
    const createdB = await service.createCredential({
      tenantId: tenantB.id,
      name: "rotate-credential-b",
      credentialType: "password",
      secret: "tenant-b-value",
    });

    await service.rotateCredential({
      credentialId: createdA.id,
      secret: "tenant-a-v2",
      version: "v2",
    });

    await expect(
      secretService.retrieve(createdA.secretName, { tenantId: tenantA.id })
    ).resolves.toBe("tenant-a-v2");
    await expect(
      secretService.retrieve(createdB.secretName, { tenantId: tenantB.id })
    ).resolves.toBe("tenant-b-value");
    await expect(
      secretService.retrieve(createdB.secretName, { tenantId: tenantA.id })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("does not touch another tenant's secret when deleting a credential", async () => {
    const createdA = await service.createCredential({
      tenantId: tenantA.id,
      name: "delete-credential-a",
      credentialType: "password",
      secret: "tenant-a-delete-value",
    });
    const createdB = await service.createCredential({
      tenantId: tenantB.id,
      name: "delete-credential-b",
      credentialType: "password",
      secret: "tenant-b-delete-value",
    });

    await service.deleteCredential(createdA.id);

    await expect(
      secretService.exists(createdA.secretName, { tenantId: tenantA.id })
    ).resolves.toBe(false);
    await expect(
      secretService.retrieve(createdB.secretName, { tenantId: tenantB.id })
    ).resolves.toBe("tenant-b-delete-value");
  });
});
