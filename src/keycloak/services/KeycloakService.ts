import { description } from "@decaf-ts/decoration";
import {
  ClientBasedService,
  MaybeContextualArg,
  service,
} from "@decaf-ts/core";
import { InternalError } from "@decaf-ts/db-decorators";
import type {
  KeycloakBrokerSetupConfig,
  KeycloakSetupConfig,
  KeycloakUser,
} from "../types";
import type { AxiosInstance } from "axios";
import { loadAxios } from "../../shared/http/axios";
import * as https from "node:https";

import { KeycloakRealmService } from "./KeycloakRealmService";
import { KeycloakUserService } from "./KeycloakUserService";
import { KeycloakRoleService } from "./KeycloakRoleService";
import { KeycloakClientService } from "./KeycloakClientService";
import { KeycloakIdentityProviderService } from "./KeycloakIdentityProviderService";
import { KeycloakAuthService } from "./KeycloakAuthService";
import { setKeycloakProductionResolver } from "./runtime";

type KeycloakRuntimeSetupConfig = KeycloakSetupConfig & {
  isProduction(): boolean;
};

/**
 * @description Orchestrates Keycloak realm, user, client, role, identity-provider, and auth provisioning.
 * @summary Wraps the inner Keycloak services against one {@link KeycloakSetupConfig},
 * creating the shared Axios client used for Keycloak Admin API calls. The
 * `initialize()` debug log records only `config.id` and
 * `config.client?.clientId`, never the full configuration, so credentials and
 * client secrets are not emitted.
 * @class KeycloakService
 * @extends ClientBasedService
 * @example
 * ```ts
 * import { KeycloakService } from "@decaf-ts/integrations/keycloak";
 *
 * const keycloak = new KeycloakService();
 * const { config, client } = await keycloak.initialize({
 *   id: "app",
 *   protocol: "https",
 *   host: "keycloak.example.com",
 *   client: {
 *     clientId: "app",
 *     clientName: "App",
 *     secret: process.env.KEYCLOAK_CLIENT_SECRET!,
 *     redirectUris: [],
 *     webOrigins: [],
 *   },
 * });
 * ```
 */
@description(
  "Orchestrates Keycloak realm/user/client provisioning across the inner Keycloak services"
)
export class KeycloakService extends ClientBasedService<
  AxiosInstance,
  KeycloakSetupConfig
> {
  protected realmService!: KeycloakRealmService;

  protected userService!: KeycloakUserService;

  protected roleService!: KeycloakRoleService;

  protected clientService!: KeycloakClientService;

  protected identityProviderService!: KeycloakIdentityProviderService;

  protected authService!: KeycloakAuthService;

  constructor() {
    super();
  }

  protected isProduction(): boolean {
    return !["development", "local"].includes(process.env["NODE_ENV"] ?? "");
  }

  /**
   * @description Initializes the inner Keycloak services and HTTP client.
   * @summary Stores the config and production resolver, binds and initializes
   * the six inner services with the runtime config, and creates the shared
   * Axios client. Returns the provided config alongside the client. The debug
   * log records only `config.id` and `config.client?.clientId`, never the full
   * configuration.
   * @param {...MaybeContextualArg<any>} args - Initialize arguments: the {@link KeycloakSetupConfig} and an optional decaf `Context`.
   * @returns {Promise<{config: KeycloakSetupConfig, client: AxiosInstance}>} The provided configuration and the created Axios client.
   */
  async initialize(
    ...args: MaybeContextualArg<any>
  ): Promise<{ config: KeycloakSetupConfig; client: AxiosInstance }> {
    const { log, ctxArgs } = (await this.logCtx(args, "initialize", true)).for(
      this.initialize
    );
    const config = ctxArgs[0] as KeycloakSetupConfig;
    const runtimeConfig: KeycloakRuntimeSetupConfig = {
      ...config,
      isProduction: this.isProduction.bind(this),
    };
    this._config = runtimeConfig;
    setKeycloakProductionResolver(this.isProduction.bind(this));

    log.debug(`Binding inner services...`);
    service()(KeycloakRealmService);
    service()(KeycloakUserService);
    service()(KeycloakRoleService);
    service()(KeycloakClientService);
    service()(KeycloakIdentityProviderService);
    service()(KeycloakAuthService);

    log.debug(`Initializing inner services...`);
    this.realmService = new KeycloakRealmService();
    await this.realmService.initialize(runtimeConfig, ...ctxArgs);
    this.userService = new KeycloakUserService();
    await this.userService.initialize(runtimeConfig, ...ctxArgs);
    this.roleService = new KeycloakRoleService();
    await this.roleService.initialize(runtimeConfig, ...ctxArgs);
    this.clientService = new KeycloakClientService();
    await this.clientService.initialize(runtimeConfig, ...ctxArgs);
    this.identityProviderService = new KeycloakIdentityProviderService();
    await this.identityProviderService.initialize(runtimeConfig, ...ctxArgs);
    this.authService = new KeycloakAuthService();
    await this.authService.initialize(runtimeConfig, ...ctxArgs);

    const client = await this.createHttpClient(runtimeConfig);
    this._client = client;
    log.debug(
      `Keycloak Service initialized (id=${config.id}, clientId=${config.client?.clientId ?? "unknown"})`
    );
    return { config, client };
  }

  async setupKeycloak(
    keycloakSetupConfig: KeycloakSetupConfig,
    ...args: MaybeContextualArg<any>
  ): Promise<KeycloakSetupConfig> {
    const { ctxArgs } = (await this.logCtx(args, "setupKeycloak", true)).for(
      this.setupKeycloak
    );

    const adminApiUserUUID = await this.userService.addUserToRealm(
      keycloakSetupConfig.adminApiUser!,
      {},
      ...ctxArgs
    );
    keycloakSetupConfig.adminApiUser!.usernameUUID = adminApiUserUUID;
    await this.roleService.grantRealmRolesToUser(
      keycloakSetupConfig.adminApiUser!.realm,
      adminApiUserUUID,
      ["admin"],
      ...ctxArgs
    );
    return keycloakSetupConfig;
  }

  async addRealm(
    realmName: string,
    payload: any,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "addRealm", true)).for(
      this.addRealm
    );
    await this.realmService.addRealm(realmName, payload, ...ctxArgs);
  }

  async editRealm(
    realmName: string,
    payload: any,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "editRealm", true)).for(
      this.editRealm
    );
    await this.realmService.editRealm(realmName, payload, ...ctxArgs);
  }

  async setClientRoles(
    realmName: string,
    config: Record<string, string>,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "setClientRoles", true)).for(
      this.setClientRoles
    );
    await this.realmService.setClientRoles(realmName, config, ...ctxArgs);
  }

  async removeRealm(
    realmName: string,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "removeRealm", true)).for(
      this.removeRealm
    );
    await this.realmService.removeRealm(realmName, ...ctxArgs);
  }

  async addUserToRealm(
    keycloakUser: KeycloakUser,
    payload: any,
    ...args: MaybeContextualArg<any>
  ): Promise<string> {
    const { ctxArgs } = (await this.logCtx(args, "addUserToRealm", true)).for(
      this.addUserToRealm
    );
    return this.userService.addUserToRealm(keycloakUser, payload, ...ctxArgs);
  }

  async editUser(
    realmName: string,
    userUUID: string,
    payload: any,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "editUser", true)).for(
      this.editUser
    );
    await this.userService.editUser(realmName, userUUID, payload, ...ctxArgs);
  }

  async removeUserFromRealm(
    realmName: string,
    userUUID: string,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "removeUserFromRealm", true)
    ).for(this.removeUserFromRealm);
    await this.userService.removeUserFromRealm(realmName, userUUID, ...ctxArgs);
  }

  async addRealmRolesToUser(
    realmName: string,
    userUUID: string,
    roleNames: string[],
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "addRealmRolesToUser", true)
    ).for(this.addRealmRolesToUser);
    await this.roleService.grantRealmRolesToUser(
      realmName,
      userUUID,
      roleNames,
      ...ctxArgs
    );
  }

  /**
   * Creates a realm-level role, optionally as a composite of existing roles.
   */
  async createRealmRole(
    realmName: string,
    roleName: string,
    compositeRoles: string[] | undefined,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "createRealmRole", true)).for(
      this.createRealmRole
    );
    await this.roleService.createRealmRole(
      realmName,
      roleName,
      compositeRoles,
      ...ctxArgs
    );
  }

  /**
   * Creates a client in the configured realm and returns its UUID.
   */
  async createClient(
    config: KeycloakSetupConfig,
    overrides: Partial<import("../types").KeycloakClientConfig> | undefined,
    ...args: MaybeContextualArg<any>
  ): Promise<string> {
    const { ctxArgs } = (await this.logCtx(args, "createClient", true)).for(
      this.createClient
    );
    return this.clientService.createClient(config, overrides, ...ctxArgs);
  }

  async addClientRolesToUser(
    realmName: string,
    clientUUID: string,
    userUUID: string,
    roleNames: string[],
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "addClientRolesToUser", true)
    ).for(this.addClientRolesToUser);
    await this.roleService.grantClientRolesToUser(
      realmName,
      clientUUID,
      userUUID,
      roleNames,
      ...ctxArgs
    );
  }

  async deleteAdminApiUser(
    keycloakSetupConfig: KeycloakSetupConfig,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "deleteAdminApiUser", true)
    ).for(this.deleteAdminApiUser);
    const rootAccessToken = await this.authService.getAccessToken(
      keycloakSetupConfig.rootApiUser!,
      ...ctxArgs
    );
    await this.userService.deleteUser(
      rootAccessToken,
      keycloakSetupConfig.adminApiUser!,
      ...ctxArgs
    );
  }

  async setupOrganization(
    config?: KeycloakSetupConfig,
    ...args: MaybeContextualArg<any>
  ): Promise<KeycloakSetupConfig> {
    const { ctxArgs } = (
      await this.logCtx(args, "setupOrganization", true)
    ).for(this.setupOrganization);
    const effectiveConfig = config ?? this.config;

    const adminAccessToken = await this.authService.getAccessToken(
      effectiveConfig.adminApiUser || this.config.adminApiUser!,
      ...ctxArgs
    );

    await this.realmService.createRealm(
      effectiveConfig.realmApiUser!.realm,
      {
        ...effectiveConfig.realmConfig,
        clientRoles: effectiveConfig.clientRoles,
      },
      ...ctxArgs
    );
    await this.waitForRealm(effectiveConfig.realmApiUser!.realm, ...ctxArgs);

    const realmUserUUID = await this.userService.createRealmUser(
      effectiveConfig.realmApiUser!,
      {},
      ...ctxArgs
    );
    effectiveConfig.realmApiUser!.usernameUUID = realmUserUUID;

    const realmManagementUUID = await this.clientService.getClientUUID(
      adminAccessToken,
      effectiveConfig.realmApiUser!.realm,
      "realm-management",
      ...ctxArgs
    );
    await this.roleService.assignRolesToUser(
      `/admin/realms/${effectiveConfig.realmApiUser!.realm}/clients/${realmManagementUUID}/roles`,
      `/admin/realms/${effectiveConfig.realmApiUser!.realm}/users/${realmUserUUID}/role-mappings/clients/${realmManagementUUID}`,
      ["manage-clients", "manage-identity-providers"],
      adminAccessToken,
      ...ctxArgs
    );

    const clientUUID = await this.clientService.createClient(
      effectiveConfig,
      undefined,
      ...ctxArgs
    );
    effectiveConfig.client.clientUUID = clientUUID;

    return effectiveConfig;
  }

  async setupOrganizationSSO(
    keycloakSetupConfig: KeycloakSetupConfig,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "setupOrganizationSSO", true)
    ).for(this.setupOrganizationSSO);

    await this.clientService.createClientRoles(
      keycloakSetupConfig,
      undefined,
      ...ctxArgs
    );
    if (keycloakSetupConfig.identityProvider) {
      await this.identityProviderService.createIdentityProvider(
        keycloakSetupConfig,
        undefined,
        ...ctxArgs
      );
      await this.identityProviderService.createIdentityProviderMappers(
        keycloakSetupConfig,
        undefined,
        ...ctxArgs
      );
    }
  }

  async setupBrokerIdentityProvider(
    keycloakSetupConfig: KeycloakBrokerSetupConfig,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "setupBrokerIdentityProvider", true)
    ).for(this.setupBrokerIdentityProvider);
    await this.identityProviderService.createBrokerIdentityProvider(
      keycloakSetupConfig,
      ...ctxArgs
    );
  }

  async deleteOrganization(
    realmName: string,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, "deleteOrganization", true)
    ).for(this.deleteOrganization);
    await this.realmService.removeRealm(realmName, ...ctxArgs);
  }

  private async createHttpClient(config: KeycloakSetupConfig): Promise<AxiosInstance> {
    const Axios = await loadAxios();
    return Axios.create({
      baseURL: `${config.protocol}://${config.host}`,
      headers: { "Content-Type": "application/json" },
      validateStatus: () => true,
      httpsAgent: new https.Agent({
        rejectUnauthorized: this.isProduction(),
      }),
    });
  }

  private async waitForRealm(
    realmName: string,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { ctxArgs } = (await this.logCtx(args, "waitForRealm", true)).for(
      this.waitForRealm
    );

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        await this.realmService.getRealm(realmName, ...ctxArgs);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw new InternalError(`Timed out waiting for realm ${realmName}`);
  }
}
