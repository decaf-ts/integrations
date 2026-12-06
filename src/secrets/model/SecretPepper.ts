import { BaseModel, column, pk, table, uuid } from "@decaf-ts/core";
import { model, required, type as typeOf } from "@decaf-ts/decorator-validation";
import type { SecretEncryptionMetadata } from "./Secret";

export type SecretPepperScope = "global" | "tenant";

@table("secret_peppers")
@model()
export class SecretPepper extends BaseModel {
  @pk({ type: String })
  @uuid()
  id!: string;

  @required()
  @typeOf(String)
  @column()
  scope!: SecretPepperScope;

  @typeOf(String)
  @column("tenant_id")
  tenantId?: string;

  @required()
  @typeOf(String)
  @column()
  version!: string;

  @required()
  @typeOf(String)
  @column("encrypted_value")
  encryptedValue!: string;

  @required()
  @typeOf(Object)
  @column()
  encryption!: SecretEncryptionMetadata;

  @typeOf(Boolean)
  @column()
  active: boolean = true;

  @typeOf(Boolean)
  @column()
  enabled: boolean = true;

  @column()
  rotatedAt?: Date;

  constructor(data?: Partial<SecretPepper>) {
    super(data);
  }
}
