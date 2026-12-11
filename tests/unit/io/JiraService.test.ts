/**
 * @module integrations/tests/unit/io/JiraService
 * @summary Regression coverage for the Jira JQL search transport and result
 * projection after the `/rest/api/2/search` removal.
 * @description `JiraService.search` must POST to the live
 * `/rest/api/3/search/jql` endpoint (never the removed v2 path) and preserve
 * the legacy `issues`/`startAt`/`maxResults`/`total` shape while passing
 * `nextPageToken`/`isLast` through. The suite drives the real axios client
 * through a recording adapter so the outgoing method/URL/body and the parsed
 * result are both observed, not mocked away.
 */
import { afterEach, describe, expect, it } from "@jest/globals";
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { JiraService } from "../../../src/io/jira";

interface CapturedRequest {
  method: string;
  pathname: string;
  body: Record<string, unknown>;
}

interface Harness {
  captured: CapturedRequest[];
  service: JiraService;
}

async function recordingService(
  response: Record<string, unknown>
): Promise<Harness> {
  const service = new JiraService();
  await service.initialize({
    baseUrl: "https://example.atlassian.net",
    username: "bot@example.com",
    token: "test-token",
  });

  const captured: CapturedRequest[] = [];
  service.client.defaults.adapter = async (
    config: InternalAxiosRequestConfig
  ): Promise<AxiosResponse> => {
    captured.push({
      method: (config.method ?? "get").toLowerCase(),
      pathname: new URL(config.url ?? "", config.baseURL).pathname,
      body:
        typeof config.data === "string"
          ? (JSON.parse(config.data) as Record<string, unknown>)
          : ((config.data ?? {}) as Record<string, unknown>),
    });
    return {
      data: response,
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    } as AxiosResponse;
  };

  return { captured, service };
}

describe("JiraService.search", () => {
  const services: JiraService[] = [];

  afterEach(async () => {
    while (services.length) await services.pop()!.shutdown();
  });

  it("POSTs to /rest/api/3/search/jql and never to the removed v2 path", async () => {
    const { captured, service } = await recordingService({ issues: [] });
    services.push(service);

    await service.search({ jql: "project = P" });

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("post");
    expect(captured[0].pathname).toBe("/rest/api/3/search/jql");
    expect(captured.some((r) => r.pathname === "/rest/api/2/search")).toBe(
      false
    );
    expect(captured[0].body).toEqual({ jql: "project = P", maxResults: 50 });
    expect(captured[0].body).not.toHaveProperty("fields");
    expect(captured[0].body).not.toHaveProperty("nextPageToken");
  });

  it("forwards an explicit maxResults, fields and nextPageToken", async () => {
    const { captured, service } = await recordingService({ issues: [] });
    services.push(service);

    await service.search({
      jql: "project = P",
      maxResults: 7,
      fields: ["summary", "status"],
      nextPageToken: "cursor-1",
    });

    expect(captured[0].pathname).toBe("/rest/api/3/search/jql");
    expect(captured[0].body).toEqual({
      jql: "project = P",
      maxResults: 7,
      fields: ["summary", "status"],
      nextPageToken: "cursor-1",
    });
  });

  it("keeps the legacy result shape and passes paging fields through", async () => {
    const issues = [{ key: "P-1" }, { key: "P-2" }];
    const { service } = await recordingService({
      issues,
      nextPageToken: "next-1",
      isLast: false,
    });
    services.push(service);

    const result = (await service.search({ jql: "project = P" })) as Record<
      string,
      unknown
    >;

    expect(result.issues).toEqual(issues);
    expect(result.startAt).toBe(0);
    expect(result.maxResults).toBe(50);
    expect(result.total).toBe(issues.length);
    expect(result.nextPageToken).toBe("next-1");
    expect(result.isLast).toBe(false);
  });

  it("defaults a missing issue list to an empty array", async () => {
    const { service } = await recordingService({});
    services.push(service);

    const result = (await service.search({ jql: "project = P" })) as Record<
      string,
      unknown
    >;

    expect(result.issues).toEqual([]);
    expect(result.total).toBe(0);
  });
});
