/**
 * @module integrations/tests/secrets-tenant-isolation
 * @summary Cross-tenant isolation regression coverage for {@link ModelSecretService} on RAM.
 * @description Proves the model-backed secret service is tenant-isolated even on
 * an adapter without Postgres RLS (the RAM adapter): a tenant can never
 * retrieve, list, exists-check, rotate, or delete another tenant's secret by
 * name, and unscoped secrets are only visible to unscoped reads. This is the
 * F-4 regression test for SAA-2975; it fails against the pre-fix sources, where
 * the name-based queries had no tenant predicate.
 */
import { it } from "@decaf-ts/for-testing";
import { Adapter, Repository } from "@decaf-ts/core";
import { RamAdapter, RamFlavour } from "@decaf-ts/core/ram";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { ModelSecretService } from "../../../src/secrets/model/ModelSecretService";
import { Secret } from "../../../src/secrets/model/Secret";

RamAdapter.decoration();
Adapter.setCurrent(RamFlavour);
Model.setBuilder(Model.fromModel);

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

describe("ModelSecretService tenant isolation (RAM, non-RLS)", () => {
  let ram: RamAdapter;
  let repository: Repository<Secret, any>;
  let service: ModelSecretService;

  beforeAll(async () => {
    ram = new RamAdapter();
    await ram.initialize();
    repository = Repository.forModel<Secret, Repository<Secret, any>>(Secret);
    service = new ModelSecretService();
    await service.boot(
      { provider: "model", keySecret: "tenant-isolation-test-key", keyId: "k1" },
      repository
    );
  });

  afterAll(async () => {
    await ram.shutdown();
  });

  async function rowsNamed(name: string): Promise<Secret[]> {
    return repository
      .select()
      .execute()
      .then((rows: Secret[]) => rows.filter((row) => row.name === name));
  }

  it("confines retrieve, exists, and list to the requesting tenant", async () => {
    await service.store("shared", "tenant-b-value", { tenantId: TENANT_B });

    await expect(
      service.retrieve("shared", { tenantId: TENANT_A })
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.exists("shared", { tenantId: TENANT_A })
    ).resolves.toBe(false);

    const listA = await service.list({ tenantId: TENANT_A });
    expect(listA.map((entry) => entry.name)).not.toContain("shared");

    const listB = await service.list({ tenantId: TENANT_B });
    expect(listB.map((entry) => entry.name)).toContain("shared");

    await expect(
      service.retrieve("shared", { tenantId: TENANT_B })
    ).resolves.toBe("tenant-b-value");
  });

  it("cannot delete another tenant's secret by name", async () => {
    await service.store("delete-target", "tenant-b-value", {
      tenantId: TENANT_B,
    });

    await expect(
      service.delete("delete-target", { tenantId: TENANT_A, force: true })
    ).resolves.toBeUndefined();

    await expect(
      service.retrieve("delete-target", { tenantId: TENANT_B })
    ).resolves.toBe("tenant-b-value");
    expect(await rowsNamed("delete-target")).toHaveLength(1);
  });

  it("cannot rotate another tenant's secret by name", async () => {
    await service.store("rotate-target", "tenant-b-original", {
      tenantId: TENANT_B,
    });

    await expect(
      service.rotate("rotate-target", "tenant-a-attempt", {
        tenantId: TENANT_A,
      })
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      service.retrieve("rotate-target", { tenantId: TENANT_B })
    ).resolves.toBe("tenant-b-original");
  });

  it("scopes the duplicate pre-check so the same name coexists per tenant", async () => {
    await service.store("independent", "tenant-b-value", {
      tenantId: TENANT_B,
    });

    await expect(
      service.store("independent", "tenant-a-value", { tenantId: TENANT_A })
    ).resolves.toMatchObject({ name: "independent" });

    await expect(
      service.retrieve("independent", { tenantId: TENANT_A })
    ).resolves.toBe("tenant-a-value");
    await expect(
      service.retrieve("independent", { tenantId: TENANT_B })
    ).resolves.toBe("tenant-b-value");
    expect(await rowsNamed("independent")).toHaveLength(2);
  });

  it("makes unscoped secrets visible only to unscoped reads", async () => {
    await service.store("unscoped-secret", "unscoped-value");

    await expect(service.retrieve("unscoped-secret")).resolves.toBe(
      "unscoped-value"
    );
    await expect(service.exists("unscoped-secret")).resolves.toBe(true);
    await expect(
      service.list().then((entries) => entries.map((entry) => entry.name))
    ).resolves.toContain("unscoped-secret");

    await expect(
      service.retrieve("unscoped-secret", { tenantId: TENANT_A })
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.exists("unscoped-secret", { tenantId: TENANT_A })
    ).resolves.toBe(false);
    await expect(
      service
        .list({ tenantId: TENANT_A })
        .then((entries) => entries.map((entry) => entry.name))
    ).resolves.not.toContain("unscoped-secret");
  });

  it("supports the full same-tenant store/retrieve/rotate/delete lifecycle", async () => {
    await service.store("lifecycle-a", "v1-value", { tenantId: TENANT_A });

    await expect(
      service.retrieve("lifecycle-a", { tenantId: TENANT_A })
    ).resolves.toBe("v1-value");

    await service.rotate("lifecycle-a", "v2-value", {
      tenantId: TENANT_A,
      newVersion: "v2",
    });
    await expect(
      service.retrieve("lifecycle-a", { tenantId: TENANT_A, version: "v2" })
    ).resolves.toBe("v2-value");

    await service.delete("lifecycle-a", { tenantId: TENANT_A, force: true });
    await expect(
      service.retrieve("lifecycle-a", { tenantId: TENANT_A })
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.exists("lifecycle-a", { tenantId: TENANT_A })
    ).resolves.toBe(false);
  });
});
