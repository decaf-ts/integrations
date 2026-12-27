/**
 * @module integrations/secrets/gcp/config
 * @summary Google Secret Manager configuration.
 * @description Configuration schema for the Google Secret Manager integration.
 */
import { SecretServiceConfig } from "../../secrets/core";

export interface GcpSecretManagerServiceConfig extends SecretServiceConfig {
  provider: "gcp-secret-manager";
  projectId: string;
  credentials?: any;
  /** Override the Secret Manager API host, e.g. to point at a local emulator. */
  apiEndpoint?: string;
  /** Port to use with apiEndpoint. Defaults to the gRPC default (443) if omitted. */
  port?: number;
  /**
   * Explicit opt-in to plaintext gRPC transport for a custom {@link apiEndpoint}.
   * Defaults to `false`; when not `true`, the client uses TLS credentials.
   * Only enable this for a local emulator or other insecure development setup.
   */
  allowInsecureGrpc?: boolean;
}
