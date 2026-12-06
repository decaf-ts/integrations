/**
 * @module integrations/tests/fs-secret-service-pepper
 * @summary Unit coverage for pepper/AAD handling in {@link FsSecretService}.
 * @description Uses a temporary directory to verify peppered envelopes, AAD
 * binding, fail-closed decryption for missing/wrong peppers and tampering, the
 * unknown-KDF guard, and reading legacy (no-pepper/no-AAD) v1 envelopes.
 */
import { it } from "@decaf-ts/for-testing";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CryptoService } from "@decaf-ts/crypto/integration/services/crypto";
import { FsSecretService } from "../../../src/secrets/fs/FsSecretService";
import { SecretError } from "../../../src/secrets/core/SecretErrors";
import {
  SECRET_KDF_PEPPERED,
  deriveSecretKey,
} from "../../../src/secrets/core/SecretKdf";
import { encryptSecretEnvelope } from "../../../src/secrets/core/SecretEnvelope";
import { serializeSecretPayload } from "../../../src/secrets/core/SecretSerialization";

const KEY_SECRET = "fs-pepper-test-key";
const KEY_ID = "fs-pepper-key";
const PEPPER_VALUE = Buffer.from("fs-host-pepper").toString("base64");
const OTHER_PEPPER = Buffer.from("other-host-pepper").toString("base64");

function uniqueName(prefix = "secret"): string {
  return `${prefix}-${randomUUID()}`;
}

describe("FsSecretService pepper handling", () => {
  let root: string;

  const boot = async (pepper?: {
    value: string;
    id: string;
    version: string;
  }): Promise<FsSecretService> => {
    const service = new FsSecretService();
    await service.boot({
      provider: "filesystem",
      rootPath: root,
      keySecret: KEY_SECRET,
      keyId: KEY_ID,
      ...(pepper ? { pepper } : {}),
    });
    return service;
  };

  const fileFor = (name: string) => path.join(root, `${name}.json`);

  async function readEnvelope(name: string): Promise<any> {
    return JSON.parse(await fs.readFile(fileFor(name), "utf8"));
  }

  async function writeEnvelope(name: string, envelope: any): Promise<void> {
    await fs.writeFile(fileFor(name), JSON.stringify(envelope), "utf8");
  }

  beforeAll(async () => {
    root = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "decaf-fs-pepper-")),
      "store"
    );
  });

  afterAll(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  it("writes a peppered envelope and round-trips the payload", async () => {
    const service = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("peppered");

    await service.store(name, "peppered-value");

    const envelope = await readEnvelope(name);
    expect(envelope.encryption.kdf).toBe(SECRET_KDF_PEPPERED);
    expect(envelope.encryption.pepperId).toBe("fs-pepper-1");
    expect(envelope.encryption.pepperVersion).toBe("1");
    expect(envelope.encryption.aad).toBe(name);
    await expect(service.retrieve(name)).resolves.toBe("peppered-value");
  });

  it("binds an explicit AAD to the envelope", async () => {
    const service = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("aad");

    await service.store(name, "aad-value", { aad: "credential:t:c:n" });

    const envelope = await readEnvelope(name);
    expect(envelope.encryption.aad).toBe("credential:t:c:n");
    await expect(service.retrieve(name)).resolves.toBe("aad-value");
  });

  it("fails SECRET_PEPPER_MISSING when the host pepper is unavailable", async () => {
    const peppered = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("missing-pepper");
    await peppered.store(name, "value");

    const withoutPepper = await boot();
    const failure = await withoutPepper.retrieve(name).catch((error) => error);

    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_PEPPER_MISSING");
  });

  it("fails SECRET_DECRYPTION_FAILED when the pepper value is wrong", async () => {
    const peppered = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("wrong-pepper");
    await peppered.store(name, "value");

    const wrongPepper = await boot({
      value: OTHER_PEPPER,
      id: "fs-pepper-1",
      version: "1",
    });
    const failure = await wrongPepper.retrieve(name).catch((error) => error);

    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_DECRYPTION_FAILED");
  });

  it("fails SECRET_DECRYPTION_FAILED when the AAD is tampered", async () => {
    const service = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("tampered-aad");
    await service.store(name, "value");

    const envelope = await readEnvelope(name);
    envelope.encryption.aad = "tampered-aad";
    await writeEnvelope(name, envelope);

    const failure = await service.retrieve(name).catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_DECRYPTION_FAILED");
  });

  it("fails SECRET_DECRYPTION_FAILED when the ciphertext is tampered", async () => {
    const service = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("tampered-ciphertext");
    await service.store(name, "value");

    const envelope = await readEnvelope(name);
    envelope.payload = Buffer.from("corrupted").toString("base64");
    await writeEnvelope(name, envelope);

    const failure = await service.retrieve(name).catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_DECRYPTION_FAILED");
  });

  it("fails SECRET_KDF_UNSUPPORTED for an unknown KDF", async () => {
    const service = await boot({
      value: PEPPER_VALUE,
      id: "fs-pepper-1",
      version: "1",
    });
    const name = uniqueName("unknown-kdf");
    await service.store(name, "value");

    const envelope = await readEnvelope(name);
    envelope.encryption.kdf = "argon2id-v9";
    await writeEnvelope(name, envelope);

    const failure = await service.retrieve(name).catch((error) => error);
    expect(failure).toBeInstanceOf(SecretError);
    expect(failure.secretCode).toBe("SECRET_KDF_UNSUPPORTED");
  });

  it("reads a legacy v1 envelope written without pepper or AAD", async () => {
    const crypto = new CryptoService();
    await crypto.boot({});
    const name = uniqueName("legacy");
    const derived = await deriveSecretKey(crypto, KEY_SECRET);
    const serialized = serializeSecretPayload("legacy-fs-value");
    const { encryptedData, metadata } = await encryptSecretEnvelope(
      JSON.stringify(serialized),
      KEY_ID,
      derived.key
    );
    const now = new Date().toISOString();
    await writeEnvelope(name, {
      schema: "decaf.fs-secret.v1",
      name,
      provider: "filesystem",
      createdAt: now,
      updatedAt: now,
      encryption: {
        keyId: metadata.keyId,
        iv: metadata.iv,
        salt: derived.salt,
      },
      payload: encryptedData,
    });

    const service = await boot();
    await expect(service.retrieve(name)).resolves.toBe("legacy-fs-value");
  });
});
