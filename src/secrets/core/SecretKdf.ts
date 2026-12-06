import { CryptoService } from "@decaf-ts/crypto/integration/services/crypto";

export const SECRET_KDF_LEGACY = "pbkdf2-sha256-v1";
export const SECRET_KDF_PEPPERED = "pbkdf2-sha256-pepper-v2";

export type SecretKdf =
  | typeof SECRET_KDF_LEGACY
  | typeof SECRET_KDF_PEPPERED;

export interface PepperMaterial {
  id: string;
  version: string;
  value: string;
  scope?: string;
  tenantId?: string;
}

export interface DerivedSecretKey {
  salt: string;
  key: string;
}

function decode(value: string): Buffer {
  return Buffer.from(value, "base64");
}

export function composeKdfSalt(salt: string, pepper?: string): string {
  const saltBytes = decode(salt);
  if (!pepper) return salt;
  return Buffer.concat([saltBytes, decode(pepper)]).toString("base64");
}

export function buildSecretAad(name: string, aad?: string): string {
  return aad ?? name;
}

export async function deriveSecretKey(
  crypto: CryptoService,
  secret: string,
  salt?: string,
  pepper?: string
): Promise<DerivedSecretKey> {
  let effectiveSalt = salt;
  if (!effectiveSalt) {
    const generated = await crypto.deriveKeyFromSecret(secret);
    effectiveSalt = crypto.extractKeyFromDerivedKey(generated).salt;
  }
  const composite = composeKdfSalt(effectiveSalt, pepper);
  const derived = await crypto.deriveKeyFromSecret(secret, composite);
  const derivedBytes = Buffer.from(derived, "base64");
  const key = derivedBytes.subarray(derivedBytes.length - 32).toString("base64");
  return { salt: effectiveSalt, key };
}
