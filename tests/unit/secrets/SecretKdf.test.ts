/**
 * @module integrations/tests/secret-kdf
 * @summary Unit coverage for the versioned secret key-derivation helpers.
 * @description Verifies the versioned KDF constants, AAD derivation, salt/pepper
 * composition and key derivation used by the peppered secret stores: salts are
 * reused verbatim when supplied, a pepper changes the derived key, and a missing
 * salt is generated per derivation.
 */
import { it } from "@decaf-ts/for-testing";
import { CryptoService } from "@decaf-ts/crypto/integration/services/crypto";
import {
  SECRET_KDF_LEGACY,
  SECRET_KDF_PEPPERED,
  buildSecretAad,
  composeKdfSalt,
  deriveSecretKey,
} from "../../../src/secrets/core/SecretKdf";

function b64(value: string): string {
  return Buffer.from(value).toString("base64");
}

describe("SecretKdf", () => {
  let crypto: CryptoService;

  beforeAll(async () => {
    crypto = new CryptoService();
    await crypto.boot({});
  });

  it("exposes stable versioned KDF identifiers", () => {
    expect(SECRET_KDF_LEGACY).toBe("pbkdf2-sha256-v1");
    expect(SECRET_KDF_PEPPERED).toBe("pbkdf2-sha256-pepper-v2");
  });

  it("defaults the AAD to the normalized secret name", () => {
    expect(buildSecretAad("my-secret")).toBe("my-secret");
  });

  it("uses an explicit AAD verbatim", () => {
    expect(buildSecretAad("my-secret", "credential:t:c:n")).toBe(
      "credential:t:c:n"
    );
  });

  it("returns the salt unchanged when no pepper is supplied", () => {
    const salt = b64("0123456789abcdef");
    expect(composeKdfSalt(salt)).toBe(salt);
  });

  it("appends the decoded pepper bytes to the salt", () => {
    const salt = b64("0123456789abcdef");
    const pepper = b64("pepper-material");
    const combined = composeKdfSalt(salt, pepper);
    expect(combined).toBe(
      Buffer.concat([
        Buffer.from(salt, "base64"),
        Buffer.from(pepper, "base64"),
      ]).toString("base64")
    );
  });

  it("derives a stable key for the same secret, salt and pepper", async () => {
    const salt = b64("fixed-salt-value");
    const pepper = b64("fixed-pepper-value");

    const first = await deriveSecretKey(crypto, "master", salt, pepper);
    const second = await deriveSecretKey(crypto, "master", salt, pepper);

    expect(first.salt).toBe(salt);
    expect(first.key).toBe(second.key);
    expect(Buffer.from(first.key, "base64")).toHaveLength(32);
  });

  it("derives a different key when the pepper changes", async () => {
    const salt = b64("fixed-salt-value");

    const withoutPepper = await deriveSecretKey(crypto, "master", salt);
    const withPepper = await deriveSecretKey(
      crypto,
      "master",
      salt,
      b64("pepper-a")
    );
    const otherPepper = await deriveSecretKey(
      crypto,
      "master",
      salt,
      b64("pepper-b")
    );

    expect(withoutPepper.key).not.toBe(withPepper.key);
    expect(withPepper.key).not.toBe(otherPepper.key);
  });

  it("derives a different key when the salt changes", async () => {
    const pepper = b64("pepper-a");
    const first = await deriveSecretKey(
      crypto,
      "master",
      b64("salt-one"),
      pepper
    );
    const second = await deriveSecretKey(
      crypto,
      "master",
      b64("salt-two"),
      pepper
    );

    expect(first.key).not.toBe(second.key);
  });

  it("generates a random 16-byte salt when none is supplied", async () => {
    const first = await deriveSecretKey(crypto, "master");
    const second = await deriveSecretKey(crypto, "master");

    expect(Buffer.from(first.salt, "base64")).toHaveLength(16);
    expect(first.salt).not.toBe(second.salt);
    expect(first.key).not.toBe(second.key);
  });
});
