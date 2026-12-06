/**
 * @module integrations/devops/totp/base32
 * @summary RFC 4648 base32 codec used by TOTP authenticator secrets.
 * @description TOTP shared secrets are conventionally exchanged as base32
 * strings (often grouped and unpadded). This module implements the encoding and
 * a tolerant decoder that accepts lowercase, whitespace, hyphen grouping, and
 * optional `=` padding, while rejecting any character outside the base32
 * alphabet.
 */
import { randomBytes } from "node:crypto";
import { totpError } from "./errors";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Encodes bytes as an unpadded, uppercase RFC 4648 base32 string. */
export function base32Encode(bytes: Buffer | Uint8Array): string {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

/**
 * Decodes a base32 string into bytes.
 *
 * @param input - Base32 text (lowercase, whitespace, hyphen grouping, and `=`
 * padding are tolerated).
 * @returns The decoded bytes.
 * @throws {TotpError} with reason `TOTP_SECRET_INVALID` for empty input or
 * characters outside the base32 alphabet.
 */
export function base32Decode(input: string): Buffer {
  const normalized = String(input ?? "")
    .trim()
    .replace(/[\s-]/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  if (!normalized) {
    throw totpError("TOTP secret is empty", "TOTP_SECRET_INVALID");
  }
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of normalized) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) {
      throw totpError(
        `TOTP secret contains a non-base32 character '${char}'`,
        "TOTP_SECRET_INVALID",
        { character: char }
      );
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

/** Generates a cryptographically random base32 shared secret (20 bytes by default = 160 bits). */
export function generateBase32Secret(bytes = 20): string {
  const length = Math.max(10, Math.floor(bytes));
  return base32Encode(randomBytes(length));
}
