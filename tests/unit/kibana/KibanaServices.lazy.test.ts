/**
 * @module integrations/tests/unit/kibana/kibana-services-lazy
 * @summary Proves the Kibana services initialize through the lazy axios loader,
 * that requests flow through the created client, and that
 * KibanaDashboardService lazily loads form-data + axios for ndjson imports.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Axios from "axios";
import {
  KibanaDashboardService,
  KibanaService,
  KibanaSpaceService,
} from "../../../src/kibana/services";
import type { KibanaSetupConfig } from "../../../src/kibana/types";

const config: KibanaSetupConfig = {
  id: "kibana-unit",
  host: "kibana.invalid",
  es_host: "es.invalid",
  protocol: "http",
  realm: "demo-realm",
  adminApiUser: { username: "elastic", password: "password" },
  realmApiUser: { username: "realm-user", password: "password" },
};

function ok(request: any, data: unknown = {}) {
  return {
    config: request,
    status: 200,
    statusText: "OK",
    headers: {},
    data,
  };
}

beforeEach(() => {
  jest.restoreAllMocks();
});

describe("Kibana services lazy axios loading", () => {
  it("initializes KibanaService through the lazy loader and issues requests through a service client", async () => {
    const service = new KibanaService();
    const { client } = await service.initialize(config);
    expect(client.defaults.baseURL).toBe("http://kibana.invalid");

    const spaceService = new KibanaSpaceService();
    await spaceService.initialize(config);

    const requests: any[] = [];
    spaceService.client.defaults.adapter = async (request: any) => {
      requests.push(request);
      return ok(request);
    };

    await spaceService.createSpace("demo-realm", {
      id: "demo-realm",
      name: "DEMO",
    });

    expect(requests).toHaveLength(1);
    expect(String(requests[0].method).toLowerCase()).toBe("post");
    expect(requests[0].url).toBe("/api/spaces/space");
    expect(requests[0].headers?.["kbn-xsrf"]).toBe("true");
    expect(requests[0].auth).toEqual({
      username: "elastic",
      password: "password",
    });
  });

  it("lazily imports form-data and axios when importing default dashboards", async () => {
    const assets = await mkdtemp(join(tmpdir(), "kibana-assets-"));
    const postSpy = jest.spyOn(Axios, "post");
    try {
      await writeFile(
        join(assets, "pla-scan.ndjson"),
        `${JSON.stringify({ type: "dashboard", id: "dashboard-1" })}\n`,
        "utf8"
      );
      const service = new KibanaDashboardService();
      await service.initialize({
        ...config,
        dashboardImportPath: relative(process.cwd(), assets),
      });

      const requests: any[] = [];
      service.client.defaults.adapter = async (request: any) => {
        requests.push(request);
        if (String(request.url).includes("saved_objects/_find")) {
          return ok(request, { saved_objects: [{ id: "dashboard-1" }] });
        }
        return ok(request, {});
      };

      postSpy.mockImplementation(async (url: string, data: any, options: any) => ({
        config: { url, data, ...(options ?? {}) },
        status: 200,
        statusText: "OK",
        headers: {},
        data: { success: true },
      }));

      const cloned = await service.cloneDefaultDashboards("demo-realm");
      expect(cloned).toBe("dashboard-1");
      expect(requests).toHaveLength(2);

      expect(postSpy).toHaveBeenCalledTimes(1);
      const [url, form, options] = postSpy.mock.calls[0] as [
        string,
        any,
        any,
      ];
      expect(url).toBe(
        "http://kibana.invalid/s/demo-realm/api/saved_objects/_import?overwrite=true"
      );
      expect(typeof form?.getHeaders).toBe("function");
      const headers = form.getHeaders();
      expect(headers["content-type"]).toMatch(/^multipart\/form-data/);
      expect(options?.headers?.["kbn-xsrf"]).toBe("true");
      expect(options?.auth).toEqual({
        username: "elastic",
        password: "password",
      });
    } finally {
      postSpy.mockRestore();
      await rm(assets, { recursive: true, force: true });
    }
  });
});
