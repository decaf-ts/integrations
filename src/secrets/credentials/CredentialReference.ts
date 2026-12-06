import { validateSecretName } from "../core/SecretName";
import { parseSecretReference } from "../core/SecretReference";
import { CredentialError } from "./errors";
import type { CredentialSecretTarget } from "./types";

export const CREDENTIAL_REFERENCE_PREFIX = "${credential:";
export const CREDENTIAL_REFERENCE_PATTERN = /\$\{credential:([^}]*)\}/g;

export function isCredentialReference(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^\$\{credential:[^}]*\}$/.test(value.trim());
}

export function containsCredentialReference(value: unknown): value is string {
  return typeof value === "string" && value.includes(CREDENTIAL_REFERENCE_PREFIX);
}

export function extractCredentialReferences(value: string): string[] {
  if (typeof value !== "string") return [];
  const references: string[] = [];
  const pattern = new RegExp(CREDENTIAL_REFERENCE_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const reference = match[1].trim();
    if (reference.length === 0) {
      throw new CredentialError(
        "CREDENTIAL_REFERENCE_INVALID",
        "Credential reference cannot be empty"
      );
    }
    if (!references.includes(reference)) {
      references.push(reference);
    }
  }
  return references;
}

export function resolveCredentialReferenceTarget(
  reference: string
): CredentialSecretTarget {
  const trimmed = (reference ?? "").trim();
  if (trimmed.length === 0) {
    throw new CredentialError(
      "CREDENTIAL_REFERENCE_INVALID",
      "Credential reference cannot be empty"
    );
  }
  if (trimmed.startsWith("secrets/")) {
    try {
      return parseSecretReference(trimmed);
    } catch (error) {
      throw new CredentialError(
        "CREDENTIAL_REFERENCE_INVALID",
        `Invalid credential reference: ${trimmed}`,
        { reference: trimmed, cause: error as Error }
      );
    }
  }
  if (!validateSecretName(trimmed)) {
    throw new CredentialError(
      "CREDENTIAL_REFERENCE_INVALID",
      `Invalid credential reference: ${trimmed}`,
      { reference: trimmed }
    );
  }
  return trimmed;
}

export function credentialReferenceToken(reference: string): string {
  return `${CREDENTIAL_REFERENCE_PREFIX}${reference}}`;
}
