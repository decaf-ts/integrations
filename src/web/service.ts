import { WebError } from "./errors";
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderInfo,
  WebProviderList,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebServiceConfig,
} from "./types";

type ResolvableProvider = {
  readonly id: string;
  available(): boolean;
};

export class WebService {
  private readonly searchProviders = new Map<string, WebSearchProvider>();
  private readonly fetchProviders = new Map<string, WebFetchProvider>();
  private config: WebServiceConfig;
  private disposed = false;

  constructor(config: WebServiceConfig = {}) {
    this.config = { ...config };
  }

  configure(config: WebServiceConfig): void {
    this.config = { ...this.config, ...config };
  }

  registerSearchProvider(provider: WebSearchProvider): () => void {
    this.assertLive();
    return this.registerProvider(this.searchProviders, provider, "search");
  }

  registerFetchProvider(provider: WebFetchProvider): () => void {
    this.assertLive();
    return this.registerProvider(this.fetchProviders, provider, "fetch");
  }

  listProviders(): WebProviderList {
    return {
      search: [...this.searchProviders.values()].map(providerInfo),
      fetch: [...this.fetchProviders.values()].map(providerInfo),
    };
  }

  getSearchProviders(): WebSearchProvider[] {
    return [...this.searchProviders.values()];
  }

  getFetchProviders(): WebFetchProvider[] {
    return [...this.fetchProviders.values()];
  }

  hasSearchProvider(id: string): boolean {
    return this.searchProviders.has(id);
  }

  hasFetchProvider(id: string): boolean {
    return this.fetchProviders.has(id);
  }

  async search(
    request: WebSearchRequest,
    signal?: AbortSignal
  ): Promise<WebSearchResult> {
    this.assertLive();
    const provider = this.selectSearchProvider();
    const result = await provider.search(request, signal);
    return capSources(result, request.maxResults);
  }

  async fetch(
    request: WebFetchRequest,
    signal?: AbortSignal
  ): Promise<WebFetchResult> {
    this.assertLive();
    const provider = this.selectFetchProvider();
    return provider.fetch(request, signal);
  }

  dispose(): void {
    this.disposed = true;
    this.searchProviders.clear();
    this.fetchProviders.clear();
  }

  private selectSearchProvider(): WebSearchProvider {
    const configuredId = this.config.searchProvider;
    if (configuredId !== undefined) {
      return resolveConfigured(
        configuredId,
        this.searchProviders,
        "search"
      ) as WebSearchProvider;
    }
    const usable = [...this.searchProviders.values()].filter((provider) =>
      provider.available()
    );
    const preferredId = this.config.preferredSearchProvider;
    if (preferredId !== undefined) {
      const preferred = usable.find((provider) => provider.id === preferredId);
      if (preferred !== undefined) return preferred;
    }
    const single = singleUsable(usable, "search");
    return single as WebSearchProvider;
  }

  private selectFetchProvider(): WebFetchProvider {
    const configuredId = this.config.fetchProvider;
    if (configuredId !== undefined) {
      return resolveConfigured(
        configuredId,
        this.fetchProviders,
        "fetch"
      ) as WebFetchProvider;
    }
    const usable = [...this.fetchProviders.values()].filter((provider) =>
      provider.available()
    );
    const single = singleUsable(usable, "fetch");
    return single as WebFetchProvider;
  }

  private registerProvider<P extends { readonly id: string }>(
    store: Map<string, P>,
    provider: P,
    kind: "search" | "fetch"
  ): () => void {
    if (
      !provider ||
      typeof provider.id !== "string" ||
      provider.id.trim().length === 0
    ) {
      throw new WebError(
        "WEB_INVALID_PROVIDER",
        `a web ${kind} provider must declare a non-empty id`
      );
    }
    if (store.has(provider.id)) {
      throw new WebError(
        "WEB_DUPLICATE_PROVIDER",
        `a web ${kind} provider with id "${provider.id}" is already registered`
      );
    }
    store.set(provider.id, provider);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (store.get(provider.id) === provider) store.delete(provider.id);
    };
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new WebError("WEB_DISPOSED", "the web service has been disposed");
    }
  }
}

function resolveConfigured(
  id: string,
  providers: ReadonlyMap<string, ResolvableProvider>,
  kind: string
): ResolvableProvider {
  const provider = providers.get(id);
  if (provider === undefined) {
    throw new WebError(
      "WEB_PROVIDER_CONFIGURED_MISSING",
      `configured web ${kind} provider "${id}" is not registered`
    );
  }
  if (!provider.available()) {
    throw new WebError(
      "WEB_PROVIDER_CONFIGURED_UNAVAILABLE",
      `configured web ${kind} provider "${id}" is registered but unavailable`
    );
  }
  return provider;
}

function singleUsable(
  usable: readonly ResolvableProvider[],
  kind: string
): ResolvableProvider {
  if (usable.length === 0) {
    throw new WebError(
      "WEB_PROVIDER_UNAVAILABLE",
      `no usable web ${kind} provider is registered`
    );
  }
  if (usable.length > 1) {
    throw new WebError(
      "WEB_PROVIDER_AMBIGUOUS",
      `multiple usable web ${kind} providers are registered (${usable
        .map((provider) => provider.id)
        .join(", ")}); configure one explicitly`
    );
  }
  return usable[0] as ResolvableProvider;
}

function providerInfo(
  provider: WebSearchProvider | WebFetchProvider
): WebProviderInfo {
  return {
    id: provider.id,
    ...(provider.title !== undefined ? { title: provider.title } : {}),
    ...(provider.description !== undefined
      ? { description: provider.description }
      : {}),
  };
}

function capSources(
  result: WebSearchResult,
  maxResults: number | undefined
): WebSearchResult {
  if (maxResults === undefined || result.sources.length <= maxResults) {
    return result;
  }
  return {
    ...result,
    sources: result.sources.slice(0, maxResults),
    truncated: true,
  };
}
