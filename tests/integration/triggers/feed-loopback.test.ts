/**
 * @module integrations/tests/integration/triggers/feed-loopback.test
 * @summary P4-03 loopback integration for the RSS and iCalendar transports.
 * @description Boots a real `node:http` server on the loopback interface and
 * fetches through each service's default `fetch`; no external network is used.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { RssService } from "../../../src/triggers/rss";
import { ICalService } from "../../../src/triggers/ical";

const RSS = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <title>Loopback feed</title>
  <link>http://loopback.test/</link>
  <description>served over 127.0.0.1</description>
  <item><title>One</title><link>http://loopback.test/1</link><pubDate>Mon, 18 Mar 2024 09:00:00 GMT</pubDate></item>
  <item><title>Two</title><link>http://loopback.test/2</link><pubDate>Mon, 18 Mar 2024 10:00:00 GMT</pubDate></item>
</channel></rss>`;

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:loopback-1",
  "SUMMARY:Loopback event",
  "DTSTART:20240318T120000Z",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/feed.xml") {
      response.writeHead(200, { "content-type": "application/rss+xml" });
      response.end(RSS);
      return;
    }
    if (path === "/calendar.ics") {
      response.writeHead(200, { "content-type": "text/calendar" });
      response.end(ICS);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe("RSS loopback fetch", () => {
  it("fetches and parses a feed served over loopback HTTP", async () => {
    const feed = await new RssService(
      {},
      { allowPrivateHosts: true }
    ).fetchFeed(`${baseUrl}/feed.xml`);
    expect(feed.title).toBe("Loopback feed");
    expect(feed.items.map((item) => item.title)).toEqual(["One", "Two"]);
  });

  it("maps a loopback 404 to a request failure", async () => {
    await expect(
      new RssService({}, { allowPrivateHosts: true }).fetchFeed(
        `${baseUrl}/missing.xml`
      )
    ).rejects.toThrow(/HTTP 404/);
  });
});

describe("iCalendar loopback fetch", () => {
  it("fetches and parses a calendar served over loopback HTTP", async () => {
    const calendar = await new ICalService(
      {},
      { allowPrivateHosts: true }
    ).fetchCalendar(`${baseUrl}/calendar.ics`);
    expect(calendar.events).toHaveLength(1);
    expect(calendar.events[0].summary).toBe("Loopback event");
    expect(calendar.events[0].start).toBe("2024-03-18T12:00:00.000Z");
  });

  it("maps a loopback 404 to a request failure", async () => {
    await expect(
      new ICalService({}, { allowPrivateHosts: true }).fetchCalendar(
        `${baseUrl}/missing.ics`
      )
    ).rejects.toThrow(/HTTP 404/);
  });
});
