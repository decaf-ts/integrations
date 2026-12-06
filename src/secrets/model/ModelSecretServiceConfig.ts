/**
 * @module integrations/secrets/model/config
 * @summary Model-backed secret service configuration.
 * @description Configuration schema for the encrypted-at-rest model secret service.
 */
import type { Repository } from "@decaf-ts/core";
import { SecretServiceConfig } from "../core";
import type { SecretPepper } from "./SecretPepper";

export interface ModelSecretPepperOptions {
  enabled?: boolean;
  keySecret?: string;
  keyId?: string;
  scope?: "global" | "tenant";
  tenantId?: string;
  repository?: Repository<SecretPepper, any>;
}

export interface ModelSecretServiceConfig extends SecretServiceConfig {
  provider: "model";
  keySecret: string;
  keyId?: string;
  pepper?: ModelSecretPepperOptions;
}
