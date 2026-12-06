import { NotFoundError } from "@decaf-ts/db-decorators";
import { SecretError } from "../core/SecretErrors";
import type { SecretMetadata, SecretPayload } from "../core/SecretTypes";
import {
  containsCredentialReference,
  credentialReferenceToken,
  extractCredentialReferences,
  isCredentialReference,
  resolveCredentialReferenceTarget,
} from "./CredentialReference";
import { CredentialError } from "./errors";
import type {
  CredentialResolverOptions,
  CredentialReferenceStore,
  CredentialSecretTarget,
  ResolvedCredential,
  ResolveCredentialOptions,
} from "./types";

const DEFAULT_CACHE_TTL_MS = 60_000;
const EXPIRY_TAG_KEYS = ["expiresAt", "expires_at", "expiry", "expires"];
const VALUE_KEYS = ["value", "secret", "token", "apiKey", "key"];

interface CacheEntry {
  value: string;
  expiresAt?: number;
  cachedAt: number;
}

interface ExtractedCredential {
  value: string;
  expiresAt?: Date;
}

export class CredentialResolver {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheTtlMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly secrets: CredentialReferenceStore,
    options: CredentialResolverOptions = {}
  ) {
    if (!secrets || typeof secrets.retrieve !== "function") {
      throw new CredentialError(
        "CREDENTIAL_PROVIDER_ERROR",
        "CredentialResolver requires a secret store with a retrieve method"
      );
    }
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.now = options.now ?? (() => new Date());
  }

  isCredentialReference(value: unknown): value is string {
    return isCredentialReference(value);
  }

  containsCredentialReference(value: unknown): value is string {
    return containsCredentialReference(value);
  }

  async resolve(
    value: string,
    options: ResolveCredentialOptions = {}
  ): Promise<string> {
    if (typeof value !== "string") {
      throw new CredentialError(
        "CREDENTIAL_REFERENCE_INVALID",
        "Credential value must be a string"
      );
    }
    const references = extractCredentialReferences(value);
    if (references.length === 0) return value;
    let resolved = value;
    for (const reference of references) {
      const credential = await this.resolveReference(reference, options);
      resolved = resolved
        .split(credentialReferenceToken(reference))
        .join(credential.value);
    }
    return resolved;
  }

  async resolveReference(
    reference: string,
    options: ResolveCredentialOptions = {}
  ): Promise<ResolvedCredential> {
    const trimmed = (reference ?? "").trim();
    if (trimmed.length === 0) {
      throw new CredentialError(
        "CREDENTIAL_REFERENCE_INVALID",
        "Credential reference cannot be empty"
      );
    }

    const now = options.now ?? this.now();
    const cached = this.cache.get(trimmed);
    if (
      cached &&
      !options.force &&
      this.cacheTtlMs > 0 &&
      now.getTime() - cached.cachedAt < this.cacheTtlMs
    ) {
      this.assertFresh(cached.expiresAt, now, trimmed);
      return {
        reference: trimmed,
        value: cached.value,
        source: "cache",
        expiresAt:
          cached.expiresAt === undefined
            ? undefined
            : new Date(cached.expiresAt),
      };
    }
    this.cache.delete(trimmed);

    const target = resolveCredentialReferenceTarget(trimmed);
    const metadataExpiry = await this.expiryFromMetadata(target, trimmed);
    let payload: SecretPayload;
    try {
      payload = await this.secrets.retrieve(target, this.retrieveOptions(options));
    } catch (error) {
      throw this.mapStoreError(error, trimmed);
    }

    const extracted = this.extractValue(payload, trimmed);
    const expiresAt = metadataExpiry ?? extracted.expiresAt;
    this.assertFresh(
      expiresAt === undefined ? undefined : expiresAt.getTime(),
      now,
      trimmed
    );

    if (this.cacheTtlMs > 0) {
      this.cache.set(trimmed, {
        value: extracted.value,
        expiresAt: expiresAt === undefined ? undefined : expiresAt.getTime(),
        cachedAt: now.getTime(),
      });
    }

    return {
      reference: trimmed,
      value: extracted.value,
      source: "store",
      expiresAt,
    };
  }

  async refresh(
    value: string,
    options: ResolveCredentialOptions = {}
  ): Promise<string> {
    const references = extractCredentialReferences(value);
    if (references.length > 0) {
      for (const reference of references) this.cache.delete(reference);
      return this.resolve(value, { ...options, force: true });
    }
    const trimmed = (value ?? "").trim();
    this.cache.delete(trimmed);
    const resolved = await this.resolveReference(trimmed, {
      ...options,
      force: true,
    });
    return resolved.value;
  }

  invalidate(reference?: string): void {
    if (reference === undefined) {
      this.cache.clear();
      return;
    }
    this.cache.delete(reference.trim());
  }

  get size(): number {
    return this.cache.size;
  }

  private assertFresh(
    expiresAt: number | undefined,
    now: Date,
    reference: string
  ): void {
    if (expiresAt === undefined) return;
    if (now.getTime() >= expiresAt) {
      this.cache.delete(reference);
      throw new CredentialError(
        "CREDENTIAL_EXPIRED",
        `Credential "${reference}" has expired`,
        { reference }
      );
    }
  }

  private retrieveOptions(options: ResolveCredentialOptions): {
    version?: string;
    namespace?: string;
  } {
    const retrieve: { version?: string; namespace?: string } = {};
    if (options.version !== undefined) retrieve.version = options.version;
    if (options.namespace !== undefined) retrieve.namespace = options.namespace;
    return retrieve;
  }

  private async expiryFromMetadata(
    target: CredentialSecretTarget,
    reference: string
  ): Promise<Date | undefined> {
    const metadata = await this.loadMetadata(target, reference);
    if (!metadata) return undefined;
    if (metadata.enabled === false) {
      throw new CredentialError(
        "CREDENTIAL_DISABLED",
        `Credential "${reference}" is disabled`,
        { reference }
      );
    }
    if (metadata.deletedAt) {
      throw new CredentialError(
        "CREDENTIAL_NOT_FOUND",
        `Credential "${reference}" was deleted`,
        { reference }
      );
    }
    return this.readExpiryTags(metadata.tags);
  }

  private isNotFound(error: unknown): boolean {
    if (error instanceof NotFoundError) return true;
    if (!error || typeof error !== "object") return false;
    const candidate = error as { name?: unknown; status?: unknown; code?: unknown };
    return (
      candidate.name === "NotFoundError" ||
      candidate.status === 404 ||
      candidate.code === 404 ||
      candidate.code === "NOT_FOUND"
    );
  }

  private async loadMetadata(
    target: CredentialSecretTarget,
    reference: string
  ): Promise<SecretMetadata | undefined> {
    if (typeof this.secrets.metadata !== "function") return undefined;
    try {
      return await this.secrets.metadata(target);
    } catch (error) {
      if (
        error instanceof SecretError &&
        (error.secretCode === "SECRET_UNSUPPORTED_OPERATION" ||
          error.secretCode === "SECRET_NOT_FOUND")
      ) {
        return undefined;
      }
      if (this.isNotFound(error)) return undefined;
      throw this.mapStoreError(error, reference);
    }
  }

  private readExpiryTags(
    tags?: Record<string, string>
  ): Date | undefined {
    if (!tags) return undefined;
    for (const key of EXPIRY_TAG_KEYS) {
      const expiry = this.readExpiryValue(tags[key]);
      if (expiry) return expiry;
    }
    return undefined;
  }

  private readExpiryValue(value: unknown): Date | undefined {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? undefined : value;
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    }
    return undefined;
  }

  private extractValue(
    payload: SecretPayload,
    reference: string
  ): ExtractedCredential {
    if (typeof payload === "string") {
      if (payload.length === 0) {
        throw new CredentialError(
          "CREDENTIAL_INVALID_PAYLOAD",
          `Credential "${reference}" has an empty value`,
          { reference }
        );
      }
      return { value: payload };
    }

    if (payload instanceof Uint8Array) {
      const value = new TextDecoder().decode(payload);
      if (value.length === 0) {
        throw new CredentialError(
          "CREDENTIAL_INVALID_PAYLOAD",
          `Credential "${reference}" has an empty value`,
          { reference }
        );
      }
      return { value };
    }

    if (payload && typeof payload === "object") {
      const record = payload as Record<string, unknown>;
      const expiresAt = this.readExpiryValue(
        record.expiresAt ?? record.expires_at
      );
      for (const key of VALUE_KEYS) {
        const candidate = record[key];
        if (typeof candidate === "string" && candidate.length > 0) {
          return { value: candidate, expiresAt };
        }
      }
      throw new CredentialError(
        "CREDENTIAL_INVALID_PAYLOAD",
        `Credential "${reference}" does not contain a usable string value`,
        { reference }
      );
    }

    throw new CredentialError(
      "CREDENTIAL_INVALID_PAYLOAD",
      `Credential "${reference}" has an unsupported payload`,
      { reference }
    );
  }

  private mapStoreError(error: unknown, reference: string): CredentialError {
    if (error instanceof CredentialError) return error;
    if (error instanceof SecretError) {
      if (error.secretCode === "SECRET_NOT_FOUND") {
        return new CredentialError(
          "CREDENTIAL_NOT_FOUND",
          `Credential "${reference}" was not found`,
          { reference, cause: error }
        );
      }
      if (error.secretCode === "SECRET_DISABLED") {
        return new CredentialError(
          "CREDENTIAL_DISABLED",
          `Credential "${reference}" is disabled`,
          { reference, cause: error }
        );
      }
    }
    if (this.isNotFound(error)) {
      return new CredentialError(
        "CREDENTIAL_NOT_FOUND",
        `Credential "${reference}" was not found`,
        { reference, cause: error as Error }
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const detail = cause ? cause.message : String(error);
    return new CredentialError(
      "CREDENTIAL_PROVIDER_ERROR",
      `Failed to resolve credential "${reference}": ${detail}`,
      { reference, cause }
    );
  }
}
