/**
 * @module integrations/tests/secret-pepper-service
 * @summary Integration coverage for {@link SecretPepperService} on RAM.
 * @description Verifies auto-provisioning of the active pepper, version
 * increments, rotation (deactivate + create), scope handling, listing and the
 * fail-closed error codes for missing/disabled/mismatched pepper rows.
 */
import { it } from "@decaf-ts/for-testing";
import { Adapter, Repository } from "@decaf-ts/core";
import { RamAdapter, RamFlavour } from "@decaf-ts/core/ram";
import { Model } from "@decaf-ts/decorator-validation";
import { ValidationError } from "@decaf-ts/db-decorators";
import { SecretPepperService } from "../../../src/secrets/model/SecretPepperService";
import { SecretPepper } from "../../../src/secrets/model/SecretPepper";
import { SecretError } from "../../../src/secrets/core/SecretErrors";

RamAdapter.decoration();
Adapter.setCurrent(RamFlavour);
Model.setBuilder(Model.fromModel);

describe("SecretPepperService (RAM)", () => {
  let ram: RamAdapter;
  let repository: Repository<SecretPepper, any>;

  const boot = async (keySecret = "pepper-test-key") => {
    const service = new SecretPepperService();
    await service.boot(
      { provider: "model", keySecret, keyId: "pepper-key" },
      repository
    );
    return service;
  };

  beforeAll(async () => {
    ram = new RamAdapter();
    await ram.initialize();
    repository = Repository.forModel<SecretPepper, Repository<SecretPepper, any>>(
      SecretPepper
    );
  });

  afterAll(async () => {
    await ram.shutdown();
  });

  beforeEach(async () => {
    const rows = await repository.select().execute();
    for (const row of rows) {
      await repository.delete(row.id);
    }
  });

  it("auto-provisions a global pepper on first access", async () => {
    const service = await boot();

    const material = await service.getActive();

    expect(material.version).toBe("1");
    expect(material.scope).toBe("global");
    expect(material.tenantId).toBeUndefined();
    expect(Buffer.from(material.value, "base64")).toHaveLength(32);

    const again = await service.getActive();
    expect(again.id).toBe(material.id);
    expect(again.value).toBe(material.value);
    await expect(repository.select().execute()).resolves.toHaveLength(1);
  });

  it("assigns increasing versions to newly created peppers", async () => {
    const service = await boot();

    const first = await service.create();
    const second = await service.create();

    expect(first.version).toBe("1");
    expect(second.version).toBe("2");
    expect(first.value).not.toBe(second.value);
  });

  it("rotates by deactivating the active pepper and creating a new version", async () => {
    const service = await boot();
    const initial = await service.getActive();

    const rotated = await service.rotate();

    expect(rotated.id).not.toBe(initial.id);
    expect(rotated.version).toBe("2");

    const rows = await repository.select().execute();
    const previous = rows.find((row) => row.id === initial.id);
    expect(previous?.active).toBe(false);
    expect(previous?.rotatedAt).toBeInstanceOf(Date);

    const active = await service.getActive();
    expect(active.id).toBe(rotated.id);
    expect(active.version).toBe("2");
  });

  it("lists enabled peppers", async () => {
    const service = await boot();
    const first = await service.create();
    const rotated = await service.rotate();

    const listed = await service.list();
    expect(listed).toHaveLength(2);
    expect(listed.every((row) => row.enabled)).toBe(true);
    expect(listed.map((row) => row.id).sort()).toEqual(
      [first.id, rotated.id].sort()
    );
    expect(listed.filter((row) => row.active)).toHaveLength(1);
  });

  it("fails SECRET_PEPPER_MISSING for an unknown pepper id", async () => {
    const service = await boot();

    const failure = await service
      .getById("00000000-0000-0000-0000-000000000000")
      .catch((error) => error);

    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails SECRET_PEPPER_MISSING for a disabled pepper", async () => {
    const service = await boot();
    const material = await service.getActive();

    const row = await repository.read(material.id);
    row.enabled = false;
    await repository.update(row);

    const failure = await service.getById(material.id).catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails SECRET_PEPPER_MISMATCH when decrypted with the wrong master key", async () => {
    const creator = await boot("pepper-key-A");
    const material = await creator.getActive();

    const reader = await boot("pepper-key-B");
    const failure = await reader.getById(material.id).catch((error) => error);

    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISMATCH");
  });

  it("requires a tenantId for tenant-scoped peppers", async () => {
    const service = await boot();

    await expect(
      service.getActive({ scope: "tenant" })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("provisions independent peppers per tenant scope", async () => {
    const tenantService = new SecretPepperService();
    await tenantService.boot(
      {
        provider: "model",
        keySecret: "pepper-test-key",
        keyId: "pepper-key",
        scope: "tenant",
        tenantId: "tenant-a",
      },
      repository
    );

    const tenantA = await tenantService.getActive();
    const tenantB = await tenantService.getActive({ tenantId: "tenant-b" });

    expect(tenantA.tenantId).toBe("tenant-a");
    expect(tenantB.tenantId).toBe("tenant-b");
    expect(tenantA.id).not.toBe(tenantB.id);
    expect(tenantA.value).not.toBe(tenantB.value);
  });
});
