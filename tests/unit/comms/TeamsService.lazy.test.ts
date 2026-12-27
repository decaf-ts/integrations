/**
 * @module integrations/tests/unit/comms/teams-service-lazy
 * @summary Proves TeamsService initializes through HttpApiService's lazy axios
 * loader and that webhook and Graph channel paths use it correctly.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import Axios from "axios";
import { TeamsService } from "../../../src/comms/teams/TeamsService";

afterEach(() => {
  jest.restoreAllMocks();
});

describe("TeamsService lazy axios loading", () => {
  it("delivers webhook cards through the lazily loaded axios", async () => {
    const postSpy = jest.spyOn(Axios, "post").mockResolvedValue({
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: {},
      config: {},
    } as any);

    const service = new TeamsService();
    const { client } = await service.initialize({
      webhookUrl: "https://hooks.example.invalid/webhook",
      token: "graph-token",
      timeout: 12345,
    });

    expect(client.defaults.baseURL).toBe(
      "https://graph.microsoft.com/v1.0"
    );
    expect(client.defaults.headers?.Authorization).toBe(
      "Bearer graph-token"
    );

    await expect(
      service.sendWebhook({ title: "Deploy", text: "Release is live" })
    ).resolves.toEqual({ ok: true });

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [url, payload, options] = postSpy.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(url).toBe("https://hooks.example.invalid/webhook");
    expect(payload).toMatchObject({
      "@type": "MessageCard",
      title: "Deploy",
      text: "Release is live",
      markdown: true,
    });
    expect(options).toEqual({ timeout: 12345 });
  });

  it("sends Graph channel messages through the client built from the lazy loader", async () => {
    const service = new TeamsService();
    const { client } = await service.initialize({
      baseUrl: "https://graph.example.invalid/v1.0",
      token: "graph-token",
    });

    const requests: any[] = [];
    client.defaults.adapter = async (request: any) => {
      requests.push(request);
      return {
        config: request,
        status: 200,
        statusText: "OK",
        headers: {},
        data: { id: "message-1" },
      };
    };

    await expect(
      service.sendChannelMessage({
        teamId: "team 1",
        channelId: "channel/1",
        content: "hello",
      })
    ).resolves.toEqual({ id: "message-1" });

    expect(requests).toHaveLength(1);
    expect(String(requests[0].method).toLowerCase()).toBe("post");
    expect(requests[0].url).toBe(
      "/teams/team%201/channels/channel%2F1/messages"
    );
    expect(requests[0].baseURL).toBe("https://graph.example.invalid/v1.0");
    const body = JSON.parse(requests[0].data);
    expect(body).toEqual({
      body: { contentType: "text", content: "hello" },
    });
  });
});
