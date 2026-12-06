import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  HttpFetchProvider,
  isWebError,
  type WebError,
} from "../../../src/web";

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the promise to reject with a WebError");
}

describe("HttpFetchProvider against a loopback server", () => {
  let server: Server;
  let baseUrl: string;
  let redirectBlockedServed = false;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = request.url ?? "/";
      request.resume();
      response.on("error", () => undefined);
      if (url === "/text") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("hello world");
        return;
      }
      if (url === "/html") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end("<h1>hi</h1>");
        return;
      }
      if (url === "/redir-ok") {
        response.writeHead(302, { location: "/text" });
        response.end();
        return;
      }
      if (url === "/redir-blocked") {
        redirectBlockedServed = true;
        response.writeHead(302, { location: "http://blocked.invalid/steal" });
        response.end();
        return;
      }
      if (url === "/stream") {
        // No content-length: the body is chunked and larger than the cap.
        response.writeHead(200, { "content-type": "text/plain" });
        for (let index = 0; index < 8; index += 1) {
          response.write("0123456789");
        }
        response.end();
        return;
      }
      if (url === "/declared-large") {
        const body = "x".repeat(1000);
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-length": String(body.length),
        });
        response.end(body);
        return;
      }
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it("has the http id and reports itself available", () => {
    const provider = new HttpFetchProvider();
    expect(provider.id).toBe("http");
    expect(provider.available()).toBe(true);
  });

  it("classifies html and text bodies", async () => {
    const provider = new HttpFetchProvider({ allowlist: ["127.0.0.1"] });

    const html = await provider.fetch({ url: `${baseUrl}/html` });
    expect(html.body.kind).toBe("html");
    expect(html.body.content).toContain("<h1>hi</h1>");

    const text = await provider.fetch({ url: `${baseUrl}/text` });
    expect(text.body.kind).toBe("text");
    expect(text.body.content).toBe("hello world");
  });

  it("follows a same-host redirect to an allowlisted path and reports the final URL", async () => {
    const provider = new HttpFetchProvider({ allowlist: ["127.0.0.1"] });

    const result = await provider.fetch({ url: `${baseUrl}/redir-ok` });

    expect(result.statusCode).toBe(200);
    expect(result.url.endsWith("/text")).toBe(true);
    expect(result.body.content).toBe("hello world");
  });

  it("rejects a redirect to a disallowed host with WEB_REDIRECT_BLOCKED", async () => {
    const provider = new HttpFetchProvider({ allowlist: ["127.0.0.1"] });

    const code = await rejectionCode(
      provider.fetch({ url: `${baseUrl}/redir-blocked` })
    );

    expect(code).toBe("WEB_REDIRECT_BLOCKED");
    expect(redirectBlockedServed).toBe(true);
  });

  it("caps a streamed body at maxBytes and flags truncation", async () => {
    const maxBytes = 10;
    const provider = new HttpFetchProvider({
      allowlist: ["127.0.0.1"],
      maxBytes,
    });

    const result = await provider.fetch({ url: `${baseUrl}/stream` });

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.body.content, "utf8")).toBeLessThanOrEqual(
      maxBytes
    );
  });

  it("rejects a declared content-length above maxBytes with WEB_FETCH_TOO_LARGE", async () => {
    const provider = new HttpFetchProvider({
      allowlist: ["127.0.0.1"],
      maxBytes: 10,
    });

    expect(
      await rejectionCode(provider.fetch({ url: `${baseUrl}/declared-large` }))
    ).toBe("WEB_FETCH_TOO_LARGE");
  });

  it("rejects a disallowed host before any network call", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new Error("the provider must not touch the network");
    }) as unknown as typeof fetch;
    const provider = new HttpFetchProvider({
      allowlist: ["allowed.example"],
      fetchImpl,
    });

    const code = await rejectionCode(
      provider.fetch({ url: `${baseUrl}/text` })
    );

    expect(code).toBe("WEB_BLOCKED_URL");
    expect(calls).toBe(0);
  });
});
