import { InternalError } from "@decaf-ts/db-decorators";

export type CredentialErrorCode =
  | "CREDENTIAL_REFERENCE_INVALID"
  | "CREDENTIAL_NOT_FOUND"
  | "CREDENTIAL_EXPIRED"
  | "CREDENTIAL_DISABLED"
  | "CREDENTIAL_INVALID_PAYLOAD"
  | "CREDENTIAL_PROVIDER_ERROR";

export interface CredentialErrorOptions {
  reference?: string;
  cause?: Error;
}

export class CredentialError extends InternalError {
  readonly credentialCode: CredentialErrorCode;
  readonly reference?: string;

  constructor(
    credentialCode: CredentialErrorCode,
    message: string,
    options: CredentialErrorOptions = {}
  ) {
    super(message);
    this.credentialCode = credentialCode;
    this.reference = options.reference;
    this.name = "CredentialError";
    if (options.cause) {
      (this as any).cause = options.cause;
    }
  }
}
