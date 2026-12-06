/**
 * @module integrations/tests/model-secret-pepper
 * @summary Integration coverage for salt/pepper handling in {@link ModelSecretService} on RAM.
 * @description Verifies per-secret salt uniqueness, active-pepper key derivation,
 * fail-closed pepper errors, pepper rotation/re-encryption, payload rotation and
 * legacy (no-pepper/no-AAD) migration for the model-backed secret store.
 */
import { it } from "@decaf-ts/for-testing";
import { Adapter, Repository } from "@decaf-ts/core";
import { RamAdapter, RamFlavour } from "@decaf-ts/core/ram";
import { Model } from "@decaf-ts/decorator-validation";
import { CryptoService } from "@decaf-ts/crypto/integration/services/crypto";
import { ModelSecretService } from "../../../src/secrets/model/ModelSecretService";
import { Secret } from "../../../src/secrets/model/Secret";
import { SecretPepper } from "../../../src/secrets/model/SecretPepper";
import { SecretError } from "../../../src/secrets/core/SecretErrors";
import {
  SECRET_KDF_LEGACY,
  SECRET_KDF_PEPPERED,
} from "../../../src/secrets/core/SecretKdf";
import { serializeSecretPayload } from "../../../src/secrets/core/SecretSerialization";

RamAdapter.decoration();
Adapter.setCurrent(RamFlavour);
Model.setBuilder(Model.fromModel);

const KEY_SECRET = "model-pepper-test-key";
const KEY_ID = "model-pepper-key";

describe("ModelSecretService pepper handling (RAM)", () => {
  let ram: RamAdapter;
  let secretRepository: Repository<Secret, any>;
  let pepperRepository: Repository<SecretPepper, any>;

  const bootService = async (
    pepper: Record<string, unknown> = { repository: pepperRepository }
  ): Promise<ModelSecretService> => {
    const service = new ModelSecretService();
    await service.boot(
      { provider: "model", keySecret: KEY_SECRET, keyId: KEY_ID, pepper },
      secretRepository
    );
    return service;
  };

  async function rowsFor(name: string): Promise<Secret[]> {
    const rows: Secret[] = await secretRepository.select().execute();
    return rows.filter((row) => row.name === name);
  }

  async function rowFor(name: string): Promise<Secret> {
    const rows = await rowsFor(name);
    expect(rows.length).toBeGreaterThan(0);
    return rows[0];
  }

  async function insertLegacyRow(name: string, value: string): Promise<Secret> {
    const crypto = new CryptoService();
    await crypto.boot({});
    const derived = await crypto.deriveKeyFromSecret(KEY_SECRET);
    const { salt, key } = crypto.extractKeyFromDerivedKey(derived);
    const { encryptedData, metadata } = await crypto.encryptPayload(
      JSON.stringify(serializeSecretPayload(value)),
      KEY_ID,
      key
    );
    return secretRepository.create(
      new Secret({
        name,
        provider: "model",
        encryptedPayload: encryptedData,
        encryption: { keyId: metadata.keyId, iv: metadata.iv, salt },
        enabled: true,
      })
    );
  }

  beforeAll(async () => {
    ram = new RamAdapter();
    await ram.initialize();
    secretRepository = Repository.forModel<Secret, Repository<Secret, any>>(
      Secret
    );
    pepperRepository = Repository.forModel<
      SecretPepper,
      Repository<SecretPepper, any>
    >(SecretPepper);
  });

  afterAll(async () => {
    await ram.shutdown();
  });

  beforeEach(async () => {
    for (const repository of [secretRepository, pepperRepository]) {
      const rows: any[] = await repository.select().execute();
      for (const row of rows) {
        await repository.delete(row.id);
      }
    }
  });

  it("peppers every new secret and records kdf/pepper metadata", async () => {
    const service = await bootService();

    await service.store("peppered-new", "peppered-value");

    const row = await rowFor("peppered-new");
    expect(row.encryption.kdf).toBe(SECRET_KDF_PEPPERED);
    expect(row.encryption.pepperId).toBeTruthy();
    expect(row.encryption.pepperVersion).toBe("1");
    expect(row.encryption.aad).toBe("peppered-new");
    await expect(secretRepository.select().execute()).resolves.toHaveLength(1);
    await expect(pepperRepository.select().execute()).resolves.toHaveLength(1);
    await expect(service.retrieve("peppered-new")).resolves.toBe(
      "peppered-value"
    );
  });

  it("uses a distinct random salt for each secret", async () => {
    const service = await bootService();

    await service.store("salt-one", "value-one");
    await service.store("salt-two", "value-two");

    const first = await rowFor("salt-one");
    const second = await rowFor("salt-two");
    expect(first.encryption.salt).toBeTruthy();
    expect(second.encryption.salt).toBeTruthy();
    expect(first.encryption.salt).not.toBe(second.encryption.salt);
  });

  it("supports the legacy KDF when pepper support is explicitly disabled", async () => {
    const service = await bootService({
      enabled: false,
      repository: pepperRepository,
    });

    await service.store("legacy-opt-out", "legacy-opt-out-value");

    const row = await rowFor("legacy-opt-out");
    expect(row.encryption.kdf).toBe(SECRET_KDF_LEGACY);
    expect(row.encryption.pepperId).toBeUndefined();
    await expect(secretRepository.select().execute()).resolves.toHaveLength(1);
    await expect(service.retrieve("legacy-opt-out")).resolves.toBe(
      "legacy-opt-out-value"
    );
  });

  it("fails SECRET_PEPPER_MISSING when the recorded pepper id does not exist", async () => {
    const service = await bootService();
    await service.store("missing-pepper", "value");

    const row = await rowFor("missing-pepper");
    row.encryption = {
      ...row.encryption,
      pepperId: "00000000-0000-0000-0000-000000000000",
    };
    await secretRepository.update(row);

    const failure = await service
      .retrieve("missing-pepper")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails SECRET_PEPPER_MISSING when a peppered row records no pepper id", async () => {
    const service = await bootService();
    await service.store("no-pepper-id", "value");

    const row = await rowFor("no-pepper-id");
    row.encryption = { ...row.encryption, pepperId: undefined };
    await secretRepository.update(row);

    const failure = await service
      .retrieve("no-pepper-id")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails SECRET_PEPPER_MISSING when the recorded pepper is disabled", async () => {
    const service = await bootService();
    await service.store("disabled-pepper", "value");

    const row = await rowFor("disabled-pepper");
    const pepperRow = await pepperRepository.read(row.encryption.pepperId as string);
    pepperRow.enabled = false;
    await pepperRepository.update(pepperRow);

    const failure = await service
      .retrieve("disabled-pepper")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails decryption when the pepper value is wrong", async () => {
    const service = await bootService();
    await service.store("wrong-pepper", "value");

    const row = await rowFor("wrong-pepper");
    const pepperRow = await pepperRepository.read(row.encryption.pepperId as string);
    const crypto = new CryptoService();
    await crypto.boot({});
    const replacement = await crypto.encrypt("different-pepper", KEY_SECRET);
    pepperRow.encryptedValue = replacement.encryptedData;
    pepperRow.encryption = {
      keyId: pepperRow.encryption.keyId,
      iv: replacement.iv,
      salt: replacement.salt,
    };
    await pepperRepository.update(pepperRow);

    await expect(service.retrieve("wrong-pepper")).rejects.toThrow(/decrypt/i);
  });

  it("fails decryption when the bound AAD is tampered", async () => {
    const service = await bootService();
    await service.store("tampered-aad", "value");

    const row = await rowFor("tampered-aad");
    row.encryption = { ...row.encryption, aad: "tampered-aad-value" };
    await secretRepository.update(row);

    await expect(service.retrieve("tampered-aad")).rejects.toThrow(/decrypt/i);
  });

  it("fails decryption when the ciphertext is tampered", async () => {
    const service = await bootService();
    await service.store("tampered-ciphertext", "value");

    const row = await rowFor("tampered-ciphertext");
    row.encryptedPayload = Buffer.from("corrupted").toString("base64");
    await secretRepository.update(row);

    await expect(service.retrieve("tampered-ciphertext")).rejects.toThrow(
      /decrypt/i
    );
  });

  it("fails SECRET_KDF_UNSUPPORTED for an unknown KDF", async () => {
    const service = await bootService();
    await service.store("unknown-kdf", "value");

    const row = await rowFor("unknown-kdf");
    row.encryption = { ...row.encryption, kdf: "argon2id-v9" };
    await secretRepository.update(row);

    const failure = await service
      .retrieve("unknown-kdf")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_KDF_UNSUPPORTED");
  });

  it("rotates the pepper and re-wraps rows without changing plaintext", async () => {
    const service = await bootService();
    await service.store("rotate-pepper", "rotate-value");
    const before = await rowFor("rotate-pepper");

    const active = await service.rotatePepper();
    expect(active.version).toBe("2");

    const result = await service.reencryptForActivePepper();
    expect(result.failed).toBe(0);
    expect(result.rotated).toBeGreaterThanOrEqual(1);

    const after = await rowFor("rotate-pepper");
    expect(after.encryption.pepperId).toBe(active.id);
    expect(after.encryption.pepperVersion).toBe("2");
    expect(after.encryption.pepperId).not.toBe(before.encryption.pepperId);
    await expect(service.retrieve("rotate-pepper")).resolves.toBe("rotate-value");
  });

  it("re-wraps a rotated payload with the active pepper", async () => {
    const service = await bootService();
    await service.store("payload-rotate", "first-value");

    const active = await service.rotatePepper();
    await service.rotate("payload-rotate", "second-value");

    const row = await rowFor("payload-rotate");
    expect(row.encryption.pepperId).toBe(active.id);
    expect(row.encryption.pepperVersion).toBe("2");
    await expect(service.retrieve("payload-rotate")).resolves.toBe(
      "second-value"
    );
  });

  it("decrypts legacy no-pepper/no-AAD rows and re-wraps them", async () => {
    await insertLegacyRow("legacy-secret", "legacy-value");
    const service = await bootService();

    const legacy = await rowFor("legacy-secret");
    expect(legacy.encryption.kdf).toBeUndefined();
    expect(legacy.encryption.aad).toBeUndefined();
    await expect(service.retrieve("legacy-secret")).resolves.toBe("legacy-value");

    const result = await service.reencryptForActivePepper();
    expect(result.failed).toBe(0);
    expect(result.rotated).toBeGreaterThanOrEqual(1);

    const migrated = await rowFor("legacy-secret");
    expect(migrated.encryption.kdf).toBe(SECRET_KDF_PEPPERED);
    expect(migrated.encryption.pepperId).toBeTruthy();
    await expect(service.retrieve("legacy-secret")).resolves.toBe("legacy-value");
  });
});
