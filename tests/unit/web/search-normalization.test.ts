import {
  WebService,
  isWebError,
  normalizeDeepSeekSearchResponse,
  type WebError,
  type WebSearchProvider,
  type WebSearchResult,
  type WebSearchSource,
} from "../../../src/web";

function webCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the call to throw a WebError");
}

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the promise to reject with a WebError");
}

function searchProvider(
  id: string,
  sources: readonly WebSearchSource[],
  truncated = false
): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async (): Promise<WebSearchResult> => ({ sources, truncated }),
  };
}

function makeSources(count: number): WebSearchSource[] {
  return Array.from({ length: count }, (_, index) => ({
    url: `https://source.example/${index + 1}`,
    title: `Source ${index + 1}`,
  }));
}

describe("normalizeDeepSeekSearchResponse (Anthropic-shaped payload)", () => {
  it("dedupes web_search_tool_result items and fills a missing snippet from citations", () => {
    const payload = {
      content: [
        {
          type: "web_search_tool_result",
          content: [
            {
              type: "web_search_result",
              url: "https://a.example/one",
              title: "Alpha",
              page_age: "2024-01-01",
              snippet: "alpha snippet",
            },
            {
              type: "web_search_result",
              url: "https://b.example/two",
              title: "Beta",
              page_age: "2024-02-02",
            },
            {
              type: "web_search_result",
              url: "https://a.example/one",
              title: "Alpha duplicate",
              snippet: "duplicate should be ignored",
            },
          ],
        },
        {
          type: "text",
          text: "Here is the prose answer.",
          citations: [
            { url: "https://b.example/two", cited_text: "citation excerpt for beta" },
            { url: "https://a.example/one", cited_text: "citation for alpha" },
          ],
        },
      ],
    };

    const result = normalizeDeepSeekSearchResponse(payload);

    expect(result.truncated).toBe(false);
    expect(result.sources).toHaveLength(2);
    expect(result.sources[0]).toEqual({
      url: "https://a.example/one",
      title: "Alpha",
      snippet: "alpha snippet",
      publishedAt: "2024-01-01",
    });
    expect(result.sources[1]).toEqual({
      url: "https://b.example/two",
      title: "Beta",
      snippet: "citation excerpt for beta",
      publishedAt: "2024-02-02",
    });
    expect(result.content).toBe("Here is the prose answer.");
  });

  it("accepts a pre-normalized { sources } payload and dedupes by url", () => {
    const result = normalizeDeepSeekSearchResponse({
      sources: [
        { url: "https://x.example/1", title: "X", snippet: "s", page_age: "2023" },
        { url: "https://x.example/1", title: "X duplicate" },
        { url: "https://x.example/2" },
      ],
    });

    expect(result.sources).toHaveLength(2);
    expect(result.sources[0]).toEqual({
      url: "https://x.example/1",
      title: "X",
      snippet: "s",
      publishedAt: "2023",
    });
    expect(result.sources[1]).toEqual({ url: "https://x.example/2" });
  });

  it("rejects a payload with no web_search_tool_result blocks", () => {
    expect(
      webCodeOf(() => normalizeDeepSeekSearchResponse({ content: [] }))
    ).toBe("WEB_PROVIDER_ERROR");
    expect(webCodeOf(() => normalizeDeepSeekSearchResponse(null))).toBe(
      "WEB_PROVIDER_ERROR"
    );
  });
});

describe("WebService.search source capping", () => {
  it("truncates 3 sources to maxResults 2 and sets truncated", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("only", makeSources(3)));

    const result = await service.search({ query: "q", maxResults: 2 });

    expect(result.sources).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.sources.map((source) => source.url)).toEqual([
      "https://source.example/1",
      "https://source.example/2",
    ]);
  });

  it("leaves results untouched when under the cap", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("only", makeSources(3)));

    const result = await service.search({ query: "q" });
    expect(result.sources).toHaveLength(3);
    expect(result.truncated).toBe(false);

    const capped = await service.search({ query: "q", maxResults: 5 });
    expect(capped.sources).toHaveLength(3);
    expect(capped.truncated).toBe(false);
  });

  it("preserves a provider-declared truncated flag", async () => {
    const service = new WebService();
    service.registerSearchProvider(
      searchProvider("only", makeSources(2), true)
    );

    const result = await service.search({ query: "q" });
    expect(result.truncated).toBe(true);
  });

  it("rejects search on a disposed service", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("only", makeSources(1)));
    service.dispose();

    expect(await rejectionCode(service.search({ query: "q" }))).toBe(
      "WEB_DISPOSED"
    );
  });
});
