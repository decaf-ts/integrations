/**
 * @module integrations/tests/unit/triggers/rss.test
 * @summary P4-03 unit coverage for `RssService`: RSS2/RDF/Atom parsing and the
 * guarded `fetchFeed` transport (http/https only, non-2xx, size cap, timeout).
 * @description Parsing runs entirely offline; the transport is exercised with
 * an injected `fetch` so no network is touched.
 */
import { describe, it, expect, jest } from "@jest/globals";

import { RssService } from "../../../src/triggers/rss";

const RSS2 = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Example &amp; Co</title>
    <link>https://example.test/</link>
    <description><![CDATA[All the <news> that fits.]]></description>
    <language>en</language>
    <lastBuildDate>Mon, 18 Mar 2024 10:00:00 GMT</lastBuildDate>
    <item>
      <title><![CDATA[First & best]]></title>
      <link>https://example.test/first</link>
      <guid>urn:item:1</guid>
      <description>An &lt;escaped&gt; summary</description>
      <content:encoded><![CDATA[<p>Full body</p>]]></content:encoded>
      <dc:creator>Ada</dc:creator>
      <pubDate>Mon, 18 Mar 2024 09:00:00 GMT</pubDate>
      <category>engineering</category>
      <category>news</category>
      <enclosure url="https://example.test/a.mp3" type="audio/mpeg" length="1234" />
    </item>
    <item>
      <title>Second</title>
      <link>https://example.test/second</link>
      <pubDate>Sun, 17 Mar 2024 09:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
  <title>Atom Feed</title>
  <link rel="self" href="https://example.test/atom.self" />
  <link rel="alternate" href="https://example.test/atom" />
  <subtitle>Atom subtitle</subtitle>
  <updated>2024-03-18T10:00:00Z</updated>
  <entry>
    <id>urn:atom:1</id>
    <title>Atom entry</title>
    <link rel="self" href="https://example.test/entry.self" />
    <link rel="alternate" href="https://example.test/entry" />
    <summary>Atom summary</summary>
    <published>2024-03-18T09:00:00Z</published>
    <updated>2024-03-18T09:30:00Z</updated>
    <author><name>Grace</name></author>
    <category term="release" />
  </entry>
</feed>`;

const RDF = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
  <channel>
    <title>RDF Feed</title>
    <link>https://example.test/rdf</link>
    <description>RDF description</description>
  </channel>
  <item>
    <title>RDF item</title>
    <link>https://example.test/rdf/item</link>
    <description>RDF item body</description>
    <dc:date>2024-03-18T08:00:00Z</dc:date>
  </item>
</rdf:RDF>`;

function fetchReturning(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {}
): typeof fetch {
  return jest.fn(async () => {
    return new Response(body, {
      status: init.status ?? 200,
      headers: init.headers,
    });
  }) as unknown as typeof fetch;
}

describe("RssService.parse — RSS2", () => {
  const service = new RssService();

  it("parses channel metadata, CDATA, entities, enclosure and categories", () => {
    const feed = service.parse(RSS2);
    expect(feed.title).toBe("Example & Co");
    expect(feed.link).toBe("https://example.test/");
    expect(feed.description).toBe("All the <news> that fits.");
    expect(feed.language).toBe("en");
    expect(feed.updatedAt).toBe("2024-03-18T10:00:00.000Z");
    expect(feed.items).toHaveLength(2);

    const first = feed.items[0];
    expect(first.id).toBe("urn:item:1");
    expect(first.title).toBe("First & best");
    expect(first.description).toBe("An <escaped> summary");
    expect(first.content).toBe("<p>Full body</p>");
    expect(first.author).toBe("Ada");
    expect(first.publishedAt).toBe("2024-03-18T09:00:00.000Z");
    expect(first.categories).toEqual(["engineering", "news"]);
    expect(first.enclosures).toEqual([
      { url: "https://example.test/a.mp3", type: "audio/mpeg", length: 1234 },
    ]);
  });

  it("falls back to the link when a guid is absent", () => {
    expect(service.parse(RSS2).items[1].id).toBe("https://example.test/second");
  });
});

describe("RssService.parse — Atom and RDF", () => {
  const service = new RssService();

  it("parses Atom with the alternate link and author name", () => {
    const feed = service.parse(ATOM);
    expect(feed.title).toBe("Atom Feed");
    expect(feed.link).toBe("https://example.test/atom");
    expect(feed.description).toBe("Atom subtitle");
    expect(feed.language).toBe("en");
    expect(feed.updatedAt).toBe("2024-03-18T10:00:00.000Z");
    expect(feed.items).toHaveLength(1);
    const entry = feed.items[0];
    expect(entry.id).toBe("urn:atom:1");
    expect(entry.title).toBe("Atom entry");
    expect(entry.link).toBe("https://example.test/entry");
    expect(entry.description).toBe("Atom summary");
    expect(entry.author).toBe("Grace");
    expect(entry.publishedAt).toBe("2024-03-18T09:00:00.000Z");
    expect(entry.updatedAt).toBe("2024-03-18T09:30:00.000Z");
    expect(entry.categories).toEqual(["release"]);
  });

  it("parses the RDF items", () => {
    const feed = service.parse(RDF);
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0].title).toBe("RDF item");
    expect(feed.items[0].link).toBe("https://example.test/rdf/item");
    expect(feed.items[0].publishedAt).toBe("2024-03-18T08:00:00.000Z");
  });

  // P4-03 defect: the RDF branch reads title/link/description off the
  // <rdf:RDF> root, but RSS 1.0 places them on the child <channel>. Expected
  // values come from the channel element; actual values are undefined.
  it("surfaces RDF channel metadata (title/link/description)", () => {
    const feed = service.parse(RDF);
    expect(feed.title).toBe("RDF Feed");
    expect(feed.link).toBe("https://example.test/rdf");
    expect(feed.description).toBe("RDF description");
  });

  it("rejects XML that is not a feed", () => {
    expect(() => service.parse("<root><child/></root>")).toThrow(
      /not an RSS channel, RDF feed, or Atom feed/
    );
  });

  it("rejects malformed XML with a mismatched closing tag", () => {
    expect(() => service.parse("<rss><channel></rss></channel>")).toThrow(
      /could not be parsed/
    );
  });
});

describe("RssService.fetchFeed — guarded transport", () => {
  it("downloads and parses a feed with an injected fetch", async () => {
    const fetchImpl = fetchReturning(RSS2);
    const service = new RssService({}, { fetch: fetchImpl });
    const feed = await service.fetchFeed("https://example.test/feed.xml");
    expect(feed.items).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.test/feed.xml",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("requires a URL", async () => {
    const service = new RssService();
    await expect(service.fetchFeed()).rejects.toThrow(/requires a feed URL/);
  });

  it("rejects non-http(s) schemes before fetching", async () => {
    const fetchImpl = jest.fn() as unknown as typeof fetch;
    const service = new RssService({}, { fetch: fetchImpl });
    await expect(service.fetchFeed("ftp://example.test/feed")).rejects.toThrow(
      /must use http or https/
    );
    await expect(service.fetchFeed("file:///etc/passwd")).rejects.toThrow(
      /must use http or https/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-2xx response", async () => {
    const service = new RssService(
      {},
      { fetch: fetchReturning("gone", { status: 410 }) }
    );
    await expect(
      service.fetchFeed("https://example.test/feed.xml")
    ).rejects.toThrow(/HTTP 410/);
  });

  it("enforces the declared content-length size cap", async () => {
    const service = new RssService(
      { maxBytes: 5 },
      {
        fetch: fetchReturning("0123456789", {
          headers: { "content-length": "10" },
        }),
      }
    );
    await expect(
      service.fetchFeed("https://example.test/feed.xml")
    ).rejects.toThrow(/above the 5-byte limit/);
  });

  it("enforces the read size cap when no content-length is declared", async () => {
    const service = new RssService(
      { maxBytes: 5 },
      { fetch: fetchReturning("0123456789") }
    );
    await expect(
      service.fetchFeed("https://example.test/feed.xml")
    ).rejects.toThrow(/above the 5-byte limit/);
  });

  it("aborts a slow request when the timeout elapses", async () => {
    const slowFetch = jest.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () =>
            reject(new Error("aborted by timeout"))
          );
        })
    ) as unknown as typeof fetch;
    const service = new RssService(
      { timeoutMs: 20 },
      { fetch: slowFetch }
    );
    await expect(
      service.fetchFeed("https://example.test/slow.xml")
    ).rejects.toThrow(/request failed/);
  });

  it("blocks a literal metadata/loopback feed URL before any fetch", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:8080/feed",
      "http://[::1]/feed",
      "http://10.0.0.1/feed",
    ]) {
      const fetchImpl = jest.fn() as unknown as typeof fetch;
      const service = new RssService({}, { fetch: fetchImpl });
      await expect(service.fetchFeed(url)).rejects.toThrow(/private|loopback|metadata|blocked/i);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("re-validates a redirect hop and blocks a pivot to a metadata host", async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        })
    ) as unknown as typeof fetch;
    const service = new RssService({}, { fetch: fetchImpl });
    await expect(
      service.fetchFeed("https://example.test/feed.xml")
    ).rejects.toThrow(/private|loopback|metadata|blocked/i);
    // The metadata host must never be contacted.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows a same-host redirect to a validated destination", async () => {
    let calls = 0;
    const fetchImpl = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "/feed.xml" },
        });
      }
      return new Response(RSS2, { status: 200 });
    }) as unknown as typeof fetch;
    const service = new RssService({}, { fetch: fetchImpl });
    const feed = await service.fetchFeed("https://example.test/feed.xml");
    expect(feed.items).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
