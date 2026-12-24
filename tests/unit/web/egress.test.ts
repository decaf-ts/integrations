/**
 * @module integrations/tests/unit/web/egress
 * @summary SAA-2972 F-2 regression coverage for the centralized egress guard.
 * @description Proves the shared outbound policy blocks metadata/loopback/
 * private destinations for literal, mapped-IPv6 and known-metadata hosts, that
 * a DNS answer cannot rebind a public-looking host onto a private address, that
 * every followed redirect hop is re-validated (while a same-host redirect still
 * succeeds), and that the pinned node transport still decodes gzip and sends
 * POST bodies. All transports are local (`node:http`); no external network.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

import {
  assertEgressUrl,
  egressFetch,
  egressFetchOnce,
  isWebError,
  resolveEgressTarget,
  type ResolveHost,
  type WebError,
} from "../../../src/web";

function syncWebCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the call to throw a WebError");
}

async function asyncWebCodeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the call to reject with a WebError");
}

const BLOCKED_URLS = [
  "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
  "http://127.0.0.1:8080/internal",
  "http://[::1]/",
  "http://10.0.0.1/",
  "http://[::ffff:10.0.0.1]/",
  "http://localhost/",
  "http://metadata.google.internal/computeMetadata/v1/",
  "https://[64:ff9b::a9fe:a9fe]/v1",
  "https://[::a9fe:a9fe]/v1",
  "http://[2002:a9fe:a9fe::]/v1",
];

describe("egress guard: literal blocked destinations (SAA-2972 F-2)", () => {
  for (const url of BLOCKED_URLS) {
    it(`blocks ${url} statically and when resolving a target`, async () => {
      // Unset policy (default) and explicit false must both block.
      expect(syncWebCodeOf(() => assertEgressUrl(url))).toBe("WEB_BLOCKED_URL");
      expect(
        syncWebCodeOf(() => assertEgressUrl(url, { allowPrivateHosts: false }))
      ).toBe("WEB_BLOCKED_URL");
      await expect(
        asyncWebCodeOf(() => resolveEgressTarget(url))
      ).resolves.toBe("WEB_BLOCKED_URL");
      await expect(
        asyncWebCodeOf(() =>
          resolveEgressTarget(url, { allowPrivateHosts: false })
        )
      ).resolves.toBe("WEB_BLOCKED_URL");
    });
  }

  it("still allows an explicitly operator-trusted private host", () => {
    expect(() =>
      assertEgressUrl("http://10.0.0.1/", { allowPrivateHosts: true })
    ).not.toThrow();
  });
});

describe("egress guard: DNS rebinding (SAA-2972 F-2)", () => {
  it("blocks a public-looking host that resolves to a private address", async () => {
    const resolveHost: ResolveHost = async () => [
      { address: "10.1.2.3", family: 4 },
    ];
    // The hostname itself is not statically blocked...
    expect(() =>
      assertEgressUrl("https://cdn.public-looking.example/asset")
    ).not.toThrow();
    // ...but the resolved address is, so the target and the fetch both reject.
    await expect(
      asyncWebCodeOf(() =>
        resolveEgressTarget("https://cdn.public-looking.example/asset", {
          allowPrivateHosts: false,
          resolveHost,
        })
      )
    ).resolves.toBe("WEB_BLOCKED_URL");
    await expect(
      asyncWebCodeOf(() =>
        egressFetch(
          "https://cdn.public-looking.example/asset",
          {},
          { allowPrivateHosts: false, resolveHost }
        )
      )
    ).resolves.toBe("WEB_BLOCKED_URL");
  });

  it("judges the IPv4 address embedded in a resolved IPv6 address", async () => {
    const resolveTo = (address: string) =>
      resolveEgressTarget("https://cdn.public-looking.example/asset", {
        resolveHost: async () => [{ address, family: 6 }],
      });
    for (const address of [
      "64:ff9b::a9fe:a9fe",
      "64:FF9B::169.254.169.254",
      "0:0:0:0:0:0:a9fe:a9fe",
      "2002:0a00:0001:0:0:0:0:1",
      "0:0:0:0:0:ffff:7f00:1",
    ]) {
      await expect(asyncWebCodeOf(() => resolveTo(address))).resolves.toBe(
        "WEB_BLOCKED_URL"
      );
    }
    await expect(resolveTo("64:ff9b::808:808")).resolves.toMatchObject({
      address: "64:ff9b::808:808",
      family: 6,
    });
  });

  it("still allows an embedded address that the allowlist names", async () => {
    await expect(
      resolveEgressTarget("https://[64:ff9b::a9fe:a9fe]/v1", {
        allowlist: ["64:ff9b::a9fe:a9fe"],
      })
    ).resolves.toMatchObject({ address: "64:ff9b::a9fe:a9fe" });
  });

  it("uses the first validated address as the pinned target", async () => {
    const resolveHost: ResolveHost = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ];
    const target = await resolveEgressTarget(
      "https://cdn.public-looking.example/asset",
      { allowPrivateHosts: false, resolveHost }
    );
    expect(target.address).toBe("93.184.216.34");
    expect(target.family).toBe(4);
  });
});

describe("egress guard: redirect re-validation (SAA-2972 F-2)", () => {
  let server: Server;
  let baseUrl: string;

  const policy = {
    allowPrivateHosts: false,
    allowlist: ["127.0.0.1"],
  } as const;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/ok") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      if (url.pathname === "/redir-private") {
        response.writeHead(302, {
          location: "http://169.254.169.254/latest/meta-data/",
        });
        response.end();
        return;
      }
      if (url.pathname === "/redir-same") {
        response.writeHead(302, { location: "/ok" });
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("blocks a loopback destination when no explicit allowlist entry exists", async () => {
    await expect(
      asyncWebCodeOf(() => egressFetch(`${baseUrl}/ok`, {}, {}))
    ).resolves.toBe("WEB_BLOCKED_URL");
  });

  it("rejects a followed redirect that pivots to a metadata host", async () => {
    await expect(
      asyncWebCodeOf(() =>
        egressFetch(`${baseUrl}/redir-private`, {}, policy)
      )
    ).resolves.toBe("WEB_BLOCKED_URL");
  });

  it("re-validates each hop with egressFetchOnce (the httpRequest node path)", async () => {
    const first = await egressFetchOnce(`${baseUrl}/redir-private`, {}, policy);
    expect(first.response.status).toBe(302);
    const location = first.response.headers.get("location");
    expect(location).toBe("http://169.254.169.254/latest/meta-data/");
    await expect(
      asyncWebCodeOf(() => egressFetchOnce(location as string, {}, policy))
    ).resolves.toBe("WEB_BLOCKED_URL");
  });

  it("follows a same-host redirect to a validated destination", async () => {
    const result = await egressFetch(`${baseUrl}/redir-same`, {}, policy);
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toBe("ok");
    expect(result.url.pathname).toBe("/ok");
  });
});

describe("egress guard: pinned transport behaviour (SAA-2972 F-2)", () => {
  let server: Server;
  let baseUrl: string;
  const compressed = "compressed payload ".repeat(64);
  const gzipBody = gzipSync(Buffer.from(compressed, "utf8"));

  const policy = {
    allowPrivateHosts: false,
    allowlist: ["127.0.0.1"],
  } as const;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gzip") {
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "gzip",
          "content-length": String(gzipBody.byteLength),
        });
        response.end(gzipBody);
        return;
      }
      if (url.pathname === "/echo") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              method: request.method,
              contentType: request.headers["content-type"],
              body: Buffer.concat(chunks).toString("utf8"),
            })
          );
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("decodes a gzip response and drops the content-encoding header", async () => {
    const result = await egressFetch(`${baseUrl}/gzip`, {}, policy);
    expect(result.response.headers.get("content-encoding")).toBeNull();
    expect(await result.response.text()).toBe(compressed);
  });

  it("sends a POST body through the pinned transport", async () => {
    const payload = JSON.stringify({ id: 7, nested: { ok: true } });
    const result = await egressFetch(
      `${baseUrl}/echo`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      },
      policy
    );
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({
      method: "POST",
      contentType: "application/json",
      body: payload,
    });
  });
});
