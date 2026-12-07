/**
 * @module integrations/secrets/core/types
 * @summary Secret core types.
 * @description Shared payload, metadata, option, and configuration types for secret service implementations.
 */
export type SecretProvider =
  | "model"
  | "memory"
  | "filesystem"
  | "hashicorp-vault"
  | "aws-secrets-manager"
  | "azure-key-vault"
  | "gcp-secret-manager"
  | "1password"
  | "kubernetes";

export type SecretName = string;

export type SecretPayload = string | Record<string, unknown> | Uint8Array;

export interface SerializedSecretPayload {
  encoding: "utf8" | "json" | "base64";
  value: string;
}

export interface SecretReference {
  provider: SecretProvider;
  name: string;
  version?: string;
  path?: string;
  uri?: string;
  tenantId?: string;
  namespace?: string;
  metadata?: Record<string, string>;
}

export interface SecretMetadata {
  provider: SecretProvider;
  name: string;
  version?: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date;
  enabled?: boolean;
  contentType?: string;
  tags?: Record<string, string>;
  externalId?: string;
  uri?: string;
}

export interface SecretServiceConfig {
  provider: SecretProvider;
  keyId?: string;
  keyRotation?: {
    enabled: boolean;
    period?: string;
  };
  [key: string]: unknown;
}

export interface StoreSecretOptions {
  contentType?: string;
  tags?: Record<string, string>;
  version?: string;
  ttl?: number;
  /**
   * @description Namespace tenant that owns the secret.
   * @summary Stamped onto model-backed secrets so the namespace RLS policies
   * can scope reads and writes without joining the credential row.
   */
  tenantId?: string;
  /**
   * @description Organizational unit that owns the secret.
   */
  orgUnitId?: string;
  /**
   * @description Principal that owns the secret.
   */
  ownerPrincipalId?: string;
  /**
   * @description Backend namespace or tenant partition for the secret.
   * @summary Kubernetes uses this as the object namespace; other providers may
   * ignore it when their backend is not namespace-scoped.
   */
  namespace?: string;
  /**
   * @description Additional authenticated data bound to the ciphertext.
   * @summary Persisted with the envelope and replayed on decryption so a
   * ciphertext cannot be moved between credentials/names. When omitted the
   * store binds the normalized secret name.
   */
  aad?: string;
}

export interface RetrieveSecretOptions {
  version?: string;
  includeMetadata?: boolean;
  namespace?: string;
  /**
   * @description Explicit tenant scope for the read. When present, only rows
   * whose `tenantId` matches are returned; when omitted, only unscoped rows
   * (`tenantId IS NULL`) are considered, so a caller can never reach another
   * tenant's secret. This predicate is the authorization boundary on adapters
   * without Postgres RLS; on RLS-capable adapters the policy remains as
   * defense-in-depth.
   */
  tenantId?: string;
  /**
   * @description Optional AAD override; envelopes that recorded an AAD always
   * use the recorded value so tampering with the caller cannot relax binding.
   */
  aad?: string;
}

export interface DeleteSecretOptions {
  force?: boolean;
  version?: string;
  namespace?: string;
  /**
   * @description Explicit tenant scope for the delete. When present, only rows
   * whose `tenantId` matches are deleted; when omitted, only unscoped rows
   * (`tenantId IS NULL`) are considered. Fail-closed: another tenant's secret
   * is never reachable by name.
   */
  tenantId?: string;
}

export interface ExistsSecretOptions {
  version?: string;
  namespace?: string;
  /**
   * @description Explicit tenant scope for the existence check. When present,
   * only rows whose `tenantId` matches are counted; when omitted, only
   * unscoped rows (`tenantId IS NULL`) are considered.
   */
  tenantId?: string;
}

export interface ListSecretsOptions {
  limit?: number;
  offset?: number;
  tags?: Record<string, string>;
  enabled?: boolean;
  namespace?: string;
  /**
   * @description Explicit tenant scope for the listing. When present, only
   * rows whose `tenantId` matches are returned; when omitted, only unscoped
   * rows (`tenantId IS NULL`) are returned, so the call cannot enumerate
   * another tenant's secrets.
   */
  tenantId?: string;
}

export interface SecretMetadataOptions {
  version?: string;
  includeTags?: boolean;
  namespace?: string;
  /**
   * @description Explicit tenant scope for the metadata read. When present,
   * only rows whose `tenantId` matches are returned; when omitted, only
   * unscoped rows (`tenantId IS NULL`) are considered.
   */
  tenantId?: string;
}

export interface RotateSecretOptions {
  oldVersion?: string;
  newVersion?: string;
  keyId?: string;
  namespace?: string;
  aad?: string;
  /**
   * @description Explicit tenant scope for the rotation. When present, only a
   * row whose `tenantId` matches is rotated; when omitted, only an unscoped
   * row (`tenantId IS NULL`) is considered. Fail-closed: another tenant's
   * secret is never overwritten by name.
   */
  tenantId?: string;
}
