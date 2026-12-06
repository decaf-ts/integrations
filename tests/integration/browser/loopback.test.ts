/**
 * @module integrations/tests/integration/browser/loopback
 * @summary P2-05 loopback: drives the real Playwright provider against a local
 * `node:http` page (127.0.0.1, allowPrivateHosts) through the full browser
 * service lifecycle -- launch, navigate, snapshot, fill/click, select,
 * screenshot, tabs, cookies and close. Does not skip: a browser that cannot
 * launch fails this test with the underlying error.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BrowserService,
  BrowserValidationError,
  PlaywrightBrowserProvider,
  type BrowserConfig,
} from "../../../src/browser";

const PAGE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Loopback Browser Test</title>
  </head>
  <body>
    <h1 id="heading">Loopback</h1>
    <input id="name" placeholder="Your name" />
    <button id="greet">Greet</button>
    <select id="color">
      <option value="red">Red</option>
      <option value="green">Green</option>
      <option value="blue">Blue</option>
    </select>
    <p id="result">idle</p>
    <script>
      document.getElementById("greet").addEventListener("click", function () {
        var name = document.getElementById("name").value;
        document.getElementById("result").textContent = "Hello, " + name;
      });
      document.getElementById("color").addEventListener("change", function (event) {
        document.getElementById("result").textContent = "Color: " + event.target.value;
      });
    </script>
  </body>
</html>`;

describe("Playwright browser service loopback (P2-05)", () => {
  let server: Server;
  let baseUrl: string;
  let provider: PlaywrightBrowserProvider;
  let service: BrowserService;

  const config: BrowserConfig = {
    name: "loopback-browser",
    headless: true,
    timeout: 20_000,
    viewport: { width: 1024, height: 768 },
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE_HTML);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/`;

    provider = new PlaywrightBrowserProvider();
    service = new BrowserService({
      driver: provider,
      allowPrivateHosts: true,
    });
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it(
    "runs the full browser lifecycle against a local page",
    async () => {
      try {
        const launched = await service.launch(config);
        expect(launched.status).toBe("launched");
        expect(launched.resource.type).toBe("mastra.browser");

        const navigated = await service.navigate(config, baseUrl);
        expect(navigated.status).toBe("navigated");
        expect(navigated.url).toContain("127.0.0.1");
        expect(navigated.title).toBe("Loopback Browser Test");

        const initial = await service.snapshot(config, undefined, {
          includeText: true,
          includeHtml: true,
        });
        expect(initial.snapshot?.title).toBe("Loopback Browser Test");
        expect(initial.snapshot?.text).toContain("Loopback");
        expect(initial.snapshot?.text).toContain("idle");
        expect(initial.snapshot?.html).toContain('<input id="name"');
        expect(initial.snapshot?.html).toContain('<button id="greet"');

        await service.fill(config, "#name", "Ada");
        await service.click(config, "#greet");

        const greeted = await service.snapshot(config, undefined, {
          includeText: true,
        });
        expect(greeted.snapshot?.text).toContain("Hello, Ada");

        const selected = await service.selectOption(config, "#color", ["green"]);
        expect(selected.result).toEqual(["green"]);

        const colored = await service.snapshot(config, undefined, {
          includeText: true,
        });
        expect(colored.snapshot?.text).toContain("Color: green");

        const screenshot = await service.screenshot(config, undefined, {
          format: "png",
        });
        expect(screenshot.screenshot?.format).toBe("png");
        expect(screenshot.screenshot?.data.length).toBeGreaterThan(0);
        const bytes = Buffer.from(screenshot.screenshot!.data, "base64");
        expect(bytes.length).toBeGreaterThan(0);
        // PNG magic number.
        expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

        const tabs = await service.tabs(config);
        expect(tabs.tabs).toHaveLength(1);
        expect(tabs.tabs?.[0].url).toContain("127.0.0.1");
        expect(tabs.tabs?.[0].active).toBe(true);

        const cookies = await service.cookies(config);
        expect(Array.isArray(cookies.cookies)).toBe(true);

        const closed = await service.close();
        expect(closed.status).toBe("closed");
        expect(provider.isRunning()).toBe(false);
      } finally {
        await provider.close().catch(() => undefined);
      }
    },
    120_000
  );

  it("blocks loopback navigation without allowPrivateHosts before any launch", async () => {
    const strict = new BrowserService({ driver: new PlaywrightBrowserProvider() });
    await expect(strict.navigate(config, baseUrl)).rejects.toBeInstanceOf(
      BrowserValidationError
    );
  });
});
