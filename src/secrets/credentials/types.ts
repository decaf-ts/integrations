import type {
  RetrieveSecretOptions,
  SecretMetadata,
  SecretMetadataOptions,
  SecretPayload,
  SecretReference,
} from "../core/SecretTypes";

export type CredentialSecretTarget = string | SecretReference;

export interface CredentialReferenceStore {
  retrieve<T extends SecretPayload = SecretPayload>(
    nameOrRef: CredentialSecretTarget,
    options?: RetrieveSecretOptions,
    ...args: any[]
  ): Promise<T>;
  metadata?(
    nameOrRef: CredentialSecretTarget,
    options?: SecretMetadataOptions,
    ...args: any[]
  ): Promise<SecretMetadata | undefined>;
}

export interface ResolvedCredential {
  reference: string;
  value: string;
  source: "cache" | "store";
  expiresAt?: Date;
}

export interface ResolveCredentialOptions {
  version?: string;
  namespace?: string;
  now?: Date;
  force?: boolean;
}

export interface CredentialResolverOptions {
  cacheTtlMs?: number;
  now?: () => Date;
}
