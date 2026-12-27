import { describe, expect, it, jest } from "@jest/globals";
import { Context } from "@decaf-ts/core";
import type { Logger } from "@decaf-ts/logging";
import { KeycloakService } from "../../src/keycloak";
import type { KeycloakSetupConfig } from "../../src/keycloak";

const sentinels = [
  "SENTINEL_ROOT_PASSWORD_7c1f",
  "SENTINEL_ADMIN_PASSWORD_4b8e",
  "SENTINEL_REALM_PASSWORD_9d2a",
  "SENTINEL_CLIENT_SECRET_1f6c",
  "SENTINEL_IDP_CLIENT_SECRET_8e3b",
  "SENTINEL_FREE_FORM_CONFIG_5a9d",
];

const config: KeycloakSetupConfig = {
  id: "keycloak-logging-test",
  protocol: "http",
  host: "keycloak.invalid",
  rootApiUser: {
    realm: "master",
    apiClientId: "admin-cli",
    username: "root-admin",
    password: sentinels[0],
  },
  adminApiUser: {
    realm: "master",
    apiClientId: "admin-cli",
    username: "admin",
    password: sentinels[1],
  },
  realmApiUser: {
    realm: "example",
    apiClientId: "admin-cli",
    username: "realm-admin",
    password: sentinels[2],
  },
  client: {
    clientId: "example",
    clientName: "Example",
    secret: sentinels[3],
    redirectUris: [],
    webOrigins: [],
  },
  identityProvider: {
    alias: "external-idp",
    displayName: "External IdP",
    tenantId: "tenant",
    clientId: "idp-client",
    clientSecret: sentinels[4],
    config: {
      "upstream-signing-material": sentinels[5],
    },
  },
};

class CaptureLogger implements Logger {
  root: string[] = ["keycloak-logging-test"];
  messages: string[] = [];

  private record(level: string, msg: unknown, meta?: unknown) {
    this.messages.push(
      [
        level,
        typeof msg === "string" ? msg : String(msg),
        meta === undefined ? "" : JSON.stringify(meta),
      ].join(" ")
    );
  }

  benchmark(msg: unknown, meta?: unknown) {
    this.record("benchmark", msg, meta);
  }
  action(action: string, metaOrCode?: unknown, meta?: unknown) {
    this.record("action", action, meta ?? metaOrCode);
  }
  fatal(msg: unknown, error?: unknown, meta?: unknown) {
    this.record("fatal", msg, meta ?? error);
  }
  critical(msg: unknown, error?: unknown, meta?: unknown) {
    this.record("critical", msg, meta ?? error);
  }
  silly(msg: unknown, verbosityOrMeta?: unknown, meta?: unknown) {
    this.record("silly", msg, meta ?? verbosityOrMeta);
  }
  trace(msg: unknown, meta?: unknown) {
    this.record("trace", msg, meta);
  }
  verbose(msg: unknown, verbosityOrMeta?: unknown, meta?: unknown) {
    this.record("verbose", msg, meta ?? verbosityOrMeta);
  }
  info(msg: unknown, meta?: unknown) {
    this.record("info", msg, meta);
  }
  error(msg: unknown, error?: unknown, meta?: unknown) {
    this.record("error", msg, meta ?? error);
  }
  debug(msg: unknown, meta?: unknown) {
    this.record("debug", msg, meta);
  }
  warn(msg: unknown, meta?: unknown) {
    this.record("warn", msg, meta);
  }
  setConfig = jest.fn();
  for(..._args: any[]): this {
    return this;
  }
  clear(): this {
    return this;
  }
}

describe("KeycloakService initialize logging", () => {
  it("initializes successfully without logging credential or secret values", async () => {
    const logger = new CaptureLogger();
    const context = new Context().accumulate({
      operation: "initialize",
      logger,
    } as any);
    const service = new KeycloakService();
    const result = await service.initialize(config, context);

    expect(result.config).toBe(config);
    expect(result.client).toBeDefined();
    expect(result.client.defaults.baseURL).toBe("http://keycloak.invalid");

    const output = logger.messages.join("\n");
    expect(output).toContain("Keycloak Service initialized");
    for (const sentinel of sentinels) {
      expect(output).not.toContain(sentinel);
    }
  });
});
