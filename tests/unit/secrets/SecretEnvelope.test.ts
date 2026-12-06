/**
 * @module integrations/tests/secret-envelope
 * @summary Unit coverage for the AES-256-GCM secret envelope helpers.
 * @description Verifies round-trip encryption, random IVs, AAD binding and the
 * fail-closed behavior for wrong keys, wrong AAD, and tampered ciphertext.
 */
import { it } from "@decaf-ts/for-testing";
import { InternalError } from "@decaf-ts/db-decorators";
import {
  decryptSecretEnvelope,
  encryptSecretEnvelope,
} from "../../../src/secrets/core/SecretEnvelope";

function keyFor(seed: string): string {
  return Buffer.alloc(32, seed.charCodeAt(0) % 256).toString("base64");
}

describe("SecretEnvelope", () => {
  it("round-trips a UTF-8 payload without AAD", async () => {
    const key = keyFor("a");
    const envelope = await encryptSecretEnvelope("héllo-wörld", "k1", key);

    expect(envelope.metadata.keyId).toBe("k1");
    expect(envelope.metadata.iv).toBeTruthy();
    await expect(
      decryptSecretEnvelope(envelope.encryptedData, key)
    ).resolves.toBe("héllo-wörld");
  });

  it("round-trips a payload bound to AAD", async () => {
    const key = keyFor("a");
    const envelope = await encryptSecretEnvelope(
      "bound-payload",
      "k1",
      key,
      "credential:tenant:type:name"
    );

    await expect(
      decryptSecretEnvelope(
        envelope.encryptedData,
        key,
        "credential:tenant:type:name"
      )
    ).resolves.toBe("bound-payload");
  });

  it("uses a fresh IV so identical payloads produce different ciphertext", async () => {
    const key = keyFor("a");
    const first = await encryptSecretEnvelope("same", "k1", key);
    const second = await encryptSecretEnvelope("same", "k1", key);

    expect(first.encryptedData).not.toBe(second.encryptedData);
    expect(first.metadata.iv).not.toBe(second.metadata.iv);
  });

  it("rejects decryption with the wrong key", async () => {
    const envelope = await encryptSecretEnvelope(
      "secret",
      "k1",
      keyFor("a")
    );

    await expect(
      decryptSecretEnvelope(envelope.encryptedData, keyFor("b"))
    ).rejects.toBeInstanceOf(InternalError);
  });

  it("rejects decryption with the wrong AAD", async () => {
    const key = keyFor("a");
    const envelope = await encryptSecretEnvelope(
      "secret",
      "k1",
      key,
      "aad-one"
    );

    await expect(
      decryptSecretEnvelope(envelope.encryptedData, key, "aad-two")
    ).rejects.toBeInstanceOf(InternalError);
  });

  it("rejects decryption when AAD is omitted for a bound envelope", async () => {
    const key = keyFor("a");
    const envelope = await encryptSecretEnvelope(
      "secret",
      "k1",
      key,
      "aad-one"
    );

    await expect(
      decryptSecretEnvelope(envelope.encryptedData, key)
    ).rejects.toBeInstanceOf(InternalError);
  });

  it("rejects a tampered ciphertext", async () => {
    const key = keyFor("a");
    const envelope = await encryptSecretEnvelope("secret", "k1", key);
    const tampered = Buffer.from("garbage").toString("base64");

    await expect(
      decryptSecretEnvelope(tampered, key)
    ).rejects.toBeInstanceOf(InternalError);
    expect(envelope.encryptedData).not.toBe(tampered);
  });
});
