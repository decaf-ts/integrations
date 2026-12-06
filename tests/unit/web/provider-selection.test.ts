import {
  WebService,
  isWebError,
  type WebError,
  type WebFetchProvider,
  type WebFetchResult,
  type WebSearchProvider,
  type WebSearchResult,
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

function throwCode(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the call to throw a WebError");
}

function searchProvider(
  id: string,
  available = true
): WebSearchProvider {
  return {
    id,
    available: () => available,
    search: async (request): Promise<WebSearchResult> => ({
      content: `served-by:${id}:${request.query}`,
      sources: [
        { url: `https://${id}.example/${request.query}`, title: id },
      ],
      truncated: false,
    }),
  };
}

function fetchProvider(id: string, available = true): WebFetchProvider {
  return {
    id,
    available: () => available,
    fetch: async (request): Promise<WebFetchResult> => ({
      url: request.url,
      statusCode: 200,
      statusText: "OK",
      contentType: "text/plain",
      body: { kind: "text", content: `served-by:${id}` },
      truncated: false,
    }),
  };
}

describe("WebService provider selection", () => {
  it("auto-selects the single usable search and fetch provider", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("search-only"));
    service.registerFetchProvider(fetchProvider("fetch-only"));

    const search = await service.search({ query: "q" });
    const fetch = await service.fetch({ url: "https://example.com" });

    expect(search.content).toBe("served-by:search-only:q");
    expect(fetch.body.content).toBe("served-by:fetch-only");
  });

  it("reports WEB_PROVIDER_UNAVAILABLE when no usable search provider exists", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("off", false));

    expect(await rejectionCode(service.search({ query: "q" }))).toBe(
      "WEB_PROVIDER_UNAVAILABLE"
    );
  });

  it("reports WEB_PROVIDER_UNAVAILABLE when no usable fetch provider exists", async () => {
    const service = new WebService();
    service.registerFetchProvider(fetchProvider("off", false));

    expect(
      await rejectionCode(service.fetch({ url: "https://example.com" }))
    ).toBe("WEB_PROVIDER_UNAVAILABLE");
  });

  it("reports WEB_PROVIDER_AMBIGUOUS with two usable search providers", async () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("alpha"));
    service.registerSearchProvider(searchProvider("beta"));

    expect(await rejectionCode(service.search({ query: "q" }))).toBe(
      "WEB_PROVIDER_AMBIGUOUS"
    );
  });

  it("reports WEB_PROVIDER_AMBIGUOUS with two usable fetch providers", async () => {
    const service = new WebService();
    service.registerFetchProvider(fetchProvider("alpha"));
    service.registerFetchProvider(fetchProvider("beta"));

    expect(
      await rejectionCode(service.fetch({ url: "https://example.com" }))
    ).toBe("WEB_PROVIDER_AMBIGUOUS");
  });

  it("reports WEB_PROVIDER_CONFIGURED_MISSING for an unknown configured id", async () => {
    const service = new WebService({ searchProvider: "ghost" });
    service.registerSearchProvider(searchProvider("alpha"));

    expect(await rejectionCode(service.search({ query: "q" }))).toBe(
      "WEB_PROVIDER_CONFIGURED_MISSING"
    );
  });

  it("reports WEB_PROVIDER_CONFIGURED_UNAVAILABLE for a registered but unavailable configured id", async () => {
    const service = new WebService({ fetchProvider: "off" });
    service.registerFetchProvider(fetchProvider("off", false));

    expect(
      await rejectionCode(service.fetch({ url: "https://example.com" }))
    ).toBe("WEB_PROVIDER_CONFIGURED_UNAVAILABLE");
  });

  it("rejects a duplicate provider id", () => {
    const service = new WebService();
    service.registerSearchProvider(searchProvider("dup"));

    expect(throwCode(() => service.registerSearchProvider(searchProvider("dup")))).toBe(
      "WEB_DUPLICATE_PROVIDER"
    );
  });

  it("rejects a provider without a non-empty id", () => {
    const service = new WebService();
    expect(
      throwCode(() =>
        service.registerSearchProvider({
          id: "",
          available: () => true,
          search: async () => ({ sources: [], truncated: false }),
        })
      )
    ).toBe("WEB_INVALID_PROVIDER");
  });

  it("prefers preferredSearchProvider among multiple usable search providers", async () => {
    const service = new WebService({ preferredSearchProvider: "beta" });
    service.registerSearchProvider(searchProvider("alpha"));
    service.registerSearchProvider(searchProvider("beta"));

    const result = await service.search({ query: "q" });
    expect(result.content).toBe("served-by:beta:q");
  });

  it("honors an explicit searchProvider even when multiple are usable", async () => {
    const service = new WebService({ searchProvider: "beta" });
    service.registerSearchProvider(searchProvider("alpha"));
    service.registerSearchProvider(searchProvider("beta"));

    const result = await service.search({ query: "q" });
    expect(result.content).toBe("served-by:beta:q");
  });

  it("lists registered providers and releases them through the disposer", async () => {
    const service = new WebService();
    const release = service.registerSearchProvider(searchProvider("alpha"));
    service.registerFetchProvider(fetchProvider("http"));

    expect(service.listProviders()).toEqual({
      search: [{ id: "alpha" }],
      fetch: [{ id: "http" }],
    });

    release();
    expect(service.listProviders().search).toEqual([]);
    expect(service.hasSearchProvider("alpha")).toBe(false);
  });

  it("rejects registration after dispose with WEB_DISPOSED", () => {
    const service = new WebService();
    service.dispose();
    expect(throwCode(() => service.registerSearchProvider(searchProvider("late")))).toBe(
      "WEB_DISPOSED"
    );
  });
});
