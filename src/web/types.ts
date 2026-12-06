export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;
  readonly llmProvider?: string;
}

export interface WebSearchSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly summary?: string;
  readonly publishedAt?: string;
}

export interface WebSearchResult {
  readonly content?: string;
  readonly sources: readonly WebSearchSource[];
  readonly truncated: boolean;
}

export interface WebFetchRequest {
  readonly url: string;
}

export type WebFetchBody =
  | { readonly kind: "html"; readonly content: string }
  | { readonly kind: "text"; readonly content: string };

export interface WebFetchResult {
  readonly url: string;
  readonly statusCode: number;
  readonly statusText: string;
  readonly contentType: string | null;
  readonly body: WebFetchBody;
  readonly truncated: boolean;
}

export interface WebSearchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  available(): boolean;
  ready?(llmProvider: string | undefined): Promise<boolean>;
  search(
    request: WebSearchRequest,
    signal?: AbortSignal
  ): Promise<WebSearchResult>;
}

export interface WebFetchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  available(): boolean;
  ready?(llmProvider: string | undefined): Promise<boolean>;
  fetch(
    request: WebFetchRequest,
    signal?: AbortSignal
  ): Promise<WebFetchResult>;
}

export interface WebProviderInfo {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
}

export interface WebProviderList {
  readonly search: readonly WebProviderInfo[];
  readonly fetch: readonly WebProviderInfo[];
}

export interface WebServiceConfig {
  searchProvider?: string;
  fetchProvider?: string;
  preferredSearchProvider?: string;
}
