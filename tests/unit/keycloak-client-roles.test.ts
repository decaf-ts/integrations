import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { AxiosRequestConfig } from "axios";
import { BadRequestError, NotFoundError } from "@decaf-ts/db-decorators";
import {
  KeycloakAuthService,
  KeycloakClientService,
  KeycloakRealmService,
  KeycloakRoleService,
  KeycloakService,
  KeycloakUserService,
} from "../../src/keycloak";
import type {
  KeycloakProtocolMapper,
  KeycloakSetupConfig,
} from "../../src/keycloak";

const config = {
  id: "client-roles-test",
  protocol: "http",
  host: "keycloak.invalid",
  isProduction: () => false,
  adminApiUser: {
    realm: "master",
    apiClientId: "admin-cli",
    username: "admin",
    password: "test",
  },
  realmApiUser: {
    realm: "example",
    apiClientId: "admin-cli",
    username: "realm-admin",
    password: "test",
  },
  client: {
    clientId: "example",
    clientName: "Example",
    secret: "test",
    redirectUris: [],
    webOrigins: [],
  },
} satisfies KeycloakSetupConfig & { isProduction(): boolean };

const originalMapper: KeycloakProtocolMapper = {
  id: "mapper-id",
  name: "client roles",
  protocol: "openid-connect",
  protocolMapper: "oidc-usermodel-client-role-mapper",
  config: {
    "id.token.claim": "false",
    "userinfo.token.claim": "false",
    "access.token.claim": "true",
    "claim.name": "resource_access.${client_id}.roles",
    "jsonType.label": "String",
    multivalued: "true",
  },
};

type Reply = { status: number; data?: unknown };

function mockHttp(
  service: KeycloakRealmService,
  replies: Reply[]
): AxiosRequestConfig[] {
  const requests: AxiosRequestConfig[] = [];
  service.client.defaults.adapter = async (request) => {
    requests.push(request);
    const reply = replies.shift();
    if (!reply)
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    return {
      config: request,
      status: reply.status,
      statusText: String(reply.status),
      // Exercise string JSON responses as well as Axios's normal parsed bodies.
      data: JSON.stringify(reply.data),
      headers: {},
    };
  };
  return requests;
}

const tokenReply = (): Reply => ({
  status: 200,
  data: { access_token: "admin-token" },
});
const mapperReplies = (): Reply[] => [
  tokenReply(),
  { status: 200, data: [{ id: "scope-id", name: "roles" }] },
  {
    status: 200,
    data: [
      { ...originalMapper, id: "wrong-mapper", protocolMapper: "unrelated" },
      originalMapper,
    ],
  },
  { status: 204 },
];

class TestKeycloakService extends KeycloakService {
  get realms(): KeycloakRealmService {
    return this.realmService;
  }
}

const clientRoles: Record<string, string> = {
  "id.token.claim": "true",
  "userinfo.token.claim": "true",
};

describe("Keycloak client roles mapper settings", () => {
  let service: KeycloakRealmService;

  beforeEach(async () => {
    service = new KeycloakRealmService();
    await service.initialize(config);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("merges supplied strings through the dedicated mapper endpoint and preserves other fields", async () => {
    const requests = mockHttp(service, mapperReplies());
    await service.setClientRoles("realm /?#", clientRoles);
    const path = "/admin/realms/realm%20%2F%3F%23/client-scopes";
    expect(requests[1].url).toBe(`http://keycloak.invalid${path}`);
    expect(requests[2].url).toBe(
      `http://keycloak.invalid${path}/scope-id/protocol-mappers/models`
    );
    expect(requests[3].url).toBe(
      `http://keycloak.invalid${path}/scope-id/protocol-mappers/models/mapper-id`
    );
    expect(requests[3].method).toBe("put");
    expect(requests[3].headers?.Authorization).toBe("Bearer admin-token");
    expect(JSON.parse(requests[3].data)).toEqual({
      ...originalMapper,
      config: { ...originalMapper.config, ...clientRoles },
    });
    expect(originalMapper.config["id.token.claim"]).toBe("false");
  });

  it("supports arbitrary mapper attributes and string values", async () => {
    const settings = {
      "claim.name": "custom.roles",
      "jsonType.label": "JSON",
      "future.mapper.option": "enabled",
      "userinfo.token.claim": "false",
    };
    const requests = mockHttp(service, mapperReplies());
    await service.setClientRoles("example", settings);
    expect(JSON.parse(requests[3].data)).toEqual({
      ...originalMapper,
      config: { ...originalMapper.config, ...settings },
    });
    expect(settings).toEqual({
      "claim.name": "custom.roles",
      "jsonType.label": "JSON",
      "future.mapper.option": "enabled",
      "userinfo.token.claim": "false",
    });
  });

  it("leaves realm creation at server defaults when no settings are provided", async () => {
    const requests = mockHttp(service, [tokenReply(), { status: 201 }]);
    await service.createRealm("example", { displayName: "Example" });
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].data)).toEqual({
      realm: "example",
      enabled: true,
      displayName: "Example",
    });
  });

  it("applies KeycloakSetupConfig.clientRoles during addRealm", async () => {
    const settings = { ...clientRoles, "claim.name": "custom.roles" };
    await service.initialize({ ...config, clientRoles: settings });
    const requests = mockHttp(service, [
      tokenReply(),
      { status: 201 },
      ...mapperReplies(),
    ]);
    await service.addRealm("example", undefined);
    expect(JSON.parse(requests[1].data)).toEqual({
      realm: "example",
      enabled: true,
    });
    expect(JSON.parse(requests[5].data).config).toEqual({
      ...originalMapper.config,
      ...settings,
    });
  });

  it("accepts mapper settings in the original realm payload and excludes them from the realm POST", async () => {
    const requests = mockHttp(service, [
      tokenReply(),
      { status: 201 },
      ...mapperReplies(),
    ]);
    await service.createRealm("example", {
      displayName: "Example",
      clientRoles,
    });
    expect(JSON.parse(requests[1].data)).toEqual({
      realm: "example",
      enabled: true,
      displayName: "Example",
    });
    expect(JSON.parse(requests[5].data).config).toEqual({
      ...originalMapper.config,
      ...clientRoles,
    });
  });

  it("reports a missing roles scope without issuing a mapper update", async () => {
    const requests = mockHttp(service, [
      tokenReply(),
      { status: 200, data: [] },
    ]);
    await expect(
      service.setClientRoles("example", clientRoles)
    ).rejects.toThrow("Roles client scope not found");
    expect(requests).toHaveLength(2);
  });

  it("rejects a mapper with a matching name but the wrong mapper type", async () => {
    const requests = mockHttp(service, [
      tokenReply(),
      { status: 200, data: [{ id: "scope-id", name: "roles" }] },
      {
        status: 200,
        data: [{ ...originalMapper, protocolMapper: "unrelated" }],
      },
    ]);
    await expect(
      service.setClientRoles("example", clientRoles)
    ).rejects.toThrow("Client roles mapper not found");
    expect(requests).toHaveLength(3);
  });

  it("propagates HTTP errors when reading scopes", async () => {
    const requests = mockHttp(service, [tokenReply(), { status: 404 }]);
    await expect(
      service.setClientRoles("example", clientRoles)
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(requests).toHaveLength(2);
  });

  it("propagates mapper update failures", async () => {
    const replies = mapperReplies();
    replies[3] = { status: 400 };
    mockHttp(service, replies);
    await expect(
      service.setClientRoles("example", clientRoles)
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it("does not configure a mapper if realm creation fails", async () => {
    const requests = mockHttp(service, [tokenReply(), { status: 400 }]);
    await expect(
      service.createRealm("example", { clientRoles })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(requests).toHaveLength(2);
  });

  it("passes explicit settings through KeycloakService.setClientRoles", async () => {
    const facade = new TestKeycloakService();
    await facade.initialize(config);
    const requests = mockHttp(facade.realms, mapperReplies());
    await facade.setClientRoles("example", clientRoles);
    expect(JSON.parse(requests[3].data).config).toEqual({
      ...originalMapper.config,
      ...clientRoles,
    });
  });

  it.each([
    {
      "id.token.claim": "false",
      "userinfo.token.claim": "true",
      "claim.name": "custom.roles",
    },
    undefined,
  ])(
    "uses per-organization clientRoles without inheriting initialized settings: %j",
    async (settings) => {
      const facade = new TestKeycloakService();
      await facade.initialize({ ...config, clientRoles });
      jest
        .spyOn(KeycloakAuthService.prototype, "getAccessToken")
        .mockResolvedValue("admin-token");
      jest
        .spyOn(KeycloakUserService.prototype, "createRealmUser")
        .mockResolvedValue("user-id");
      jest
        .spyOn(KeycloakClientService.prototype, "getClientUUID")
        .mockResolvedValue("management-id");
      jest
        .spyOn(KeycloakClientService.prototype, "createClient")
        .mockResolvedValue("client-id");
      jest
        .spyOn(KeycloakRoleService.prototype, "assignRolesToUser")
        .mockResolvedValue(undefined);
      const requests = mockHttp(facade.realms, [
        tokenReply(),
        { status: 201 },
        ...(settings ? mapperReplies() : []),
        tokenReply(),
        { status: 200, data: { realm: "example" } },
      ]);
      await facade.setupOrganization({ ...config, clientRoles: settings });
      const updates = requests.filter((request) => request.method === "put");
      if (settings) {
        expect(updates).toHaveLength(1);
        expect(JSON.parse(updates[0].data).config).toEqual({
          ...originalMapper.config,
          ...settings,
        });
      } else {
        expect(updates).toHaveLength(0);
      }
    }
  );
});
