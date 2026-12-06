import { getSubtle } from "@decaf-ts/crypto/common";
import { InternalError } from "@decaf-ts/db-decorators";

const ALGORITHM = { name: "AES-GCM", length: 256 } as const;
const IV_LENGTH = 12;

export interface EncryptedSecretEnvelope {
  encryptedData: string;
  metadata: { keyId: string; iv: string };
}

function aadBytes(aad?: string): Uint8Array | undefined {
  return aad ? new TextEncoder().encode(aad) : undefined;
}

export async function encryptSecretEnvelope(
  payload: string,
  keyId: string,
  key: string,
  aad?: string
): Promise<EncryptedSecretEnvelope> {
  try {
    const subtle = await getSubtle();
    const salt = cryptoRandomBytes(IV_LENGTH);
    const keyBuffer = Buffer.from(key, "base64");
    const importedKey = await subtle.importKey(
      "raw",
      keyBuffer,
      ALGORITHM as any,
      false,
      ["encrypt"]
    );
    const params: Record<string, unknown> = { ...ALGORITHM, iv: salt };
    const data = aadBytes(aad);
    if (data) params.additionalData = data;
    const encryptedBuffer = await subtle.encrypt(
      params as any,
      importedKey,
      new TextEncoder().encode(payload)
    );
    const encryptedBytes = new Uint8Array(encryptedBuffer);
    const combined = new Uint8Array(IV_LENGTH + encryptedBytes.length);
    combined.set(salt);
    combined.set(encryptedBytes, IV_LENGTH);
    return {
      encryptedData: Buffer.from(combined).toString("base64"),
      metadata: { keyId, iv: Buffer.from(salt).toString("base64") },
    };
  } catch (error) {
    throw new InternalError(
      `Failed to encrypt payload: ${(error as Error).message}`
    );
  }
}

export async function decryptSecretEnvelope(
  encryptedData: string,
  key: string,
  aad?: string
): Promise<string> {
  try {
    const subtle = await getSubtle();
    const combined = Buffer.from(encryptedData, "base64");
    const iv = combined.slice(0, IV_LENGTH);
    const cipherText = combined.slice(IV_LENGTH);
    const keyBuffer = Buffer.from(key, "base64");
    const importedKey = await subtle.importKey(
      "raw",
      keyBuffer,
      ALGORITHM as any,
      false,
      ["decrypt"]
    );
    const params: Record<string, unknown> = { ...ALGORITHM, iv };
    const data = aadBytes(aad);
    if (data) params.additionalData = data;
    const decryptedBuffer = await subtle.decrypt(
      params as any,
      importedKey,
      cipherText
    );
    return new TextDecoder().decode(decryptedBuffer);
  } catch (error) {
    throw new InternalError(
      `Failed to decrypt payload: ${(error as Error).message}`
    );
  }
}

function cryptoRandomBytes(length: number): Uint8Array {
  const webcrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (!webcrypto || typeof webcrypto.getRandomValues !== "function") {
    throw new InternalError("No secure random source available for secret IV");
  }
  return webcrypto.getRandomValues(new Uint8Array(length));
}
