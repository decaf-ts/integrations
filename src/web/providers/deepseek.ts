import { WebError } from "../errors";
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from "../types";

export const DEEPSEEK_DEFAULT_BASE_URL =
  "https://api.deepseek.com/anthropic/v1";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-v4-flash";
export const DEEPSEEK_DEFAULT_API_VERSION = "2023-06-01";
export const DEEPSEEK_DEFAULT_MAX_TOKENS = 4096;
export const DEEPSEEK_DEFAULT_MAX_USES = 5;
export const DEEPSEEK_PROVIDER_ID = "deepseek-search";

export interface DeepSeekSearchProviderOptions {
  id?: string;
  title?: string;
  description?: string;
  baseURL?: string;
  apiKey?: string;
  model?: string;
  apiVersion?: string;
  maxTokens?: number;
  maxUses?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  available?: () => boolean;
}

interface ResultItemLike {
  type?: string;
  url?: string;
  title?: string | null;
  page_age?: string | null;
  snippet?: string | null;
}

interface CitationLike {
  url?: string | null;
  cited_text?: string | null;
}

interface ContentBlockLike {
  type?: string;
  content?: ResultItemLike[];
  text?: string | null;
  citations?: CitationLike[];
}

interface ResponseLike {
  content?: ContentBlockLike[];
  sources?: ResultItemLike[];
}

export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;

  private readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly apiVersion: string;
  private readonly maxTokens: number;
  private readonly maxUses: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly availability?: () => boolean;

  constructor(options: DeepSeekSearchProviderOptions) {
    this.id = options.id ?? DEEPSEEK_PROVIDER_ID;
    if (options.title !== undefined) this.title = options.title;
    if (options.description !== undefined)
      this.description = options.description;
    this.baseURL = (options.baseURL ?? DEEPSEEK_DEFAULT_BASE_URL).replace(
      /\/+$/,
      ""
    );
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    this.model = options.model ?? DEEPSEEK_DEFAULT_MODEL;
    this.apiVersion = options.apiVersion ?? DEEPSEEK_DEFAULT_API_VERSION;
    this.maxTokens = options.maxTokens ?? DEEPSEEK_DEFAULT_MAX_TOKENS;
    this.maxUses = options.maxUses ?? DEEPSEEK_DEFAULT_MAX_USES;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.availability = options.available;
  }

  available(): boolean {
    if (this.availability !== undefined) return this.availability();
    return isDispatchable(this.baseURL);
  }

  async search(
    request: WebSearchRequest,
    signal?: AbortSignal
  ): Promise<WebSearchResult> {
    if (signal?.aborted) {
      throw new WebError("WEB_ABORTED", "web search aborted", {
        cause: signal.reason,
      });
    }
    if (this.apiKey === undefined || this.apiKey.length === 0) {
      throw new WebError(
        "WEB_PROVIDER_CREDENTIAL_MISSING",
        "web search has no API key configured"
      );
    }
    const endpoint = `${this.baseURL}/messages`;
    const body = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: [
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: `Perform a web search for the query: ${request.query}`,
            },
          ],
        },
      ],
      tools: [
        {
          type: "web_search_20250305" as const,
          name: "web_search",
          max_uses: this.maxUses,
        },
      ],
      thinking: { type: "disabled" as const },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const abort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "x-api-key": this.apiKey,
          authorization: `Bearer ${this.apiKey}`,
          "anthropic-version": this.apiVersion,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        let detail = "";
        try {
          const payload = (await response.json()) as {
            error?: { message?: string } | string;
            message?: string;
          };
          detail =
            typeof payload.error === "string"
              ? payload.error
              : (payload.error?.message ?? payload.message ?? "");
        } catch {
          detail = "";
        }
        throw new WebError(
          "WEB_PROVIDER_ERROR",
          `web search provider returned HTTP ${response.status}${
            detail.length > 0 ? `: ${detail}` : ""
          }`
        );
      }
      const payload = (await response.json()) as unknown;
      return normalizeDeepSeekSearchResponse(payload);
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        if (signal?.aborted) {
          throw new WebError("WEB_ABORTED", "web search aborted", {
            cause: signal.reason ?? error,
          });
        }
        throw new WebError(
          "WEB_FETCH_TIMEOUT",
          `web search timed out after ${this.timeoutMs}ms`,
          { cause: error }
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}

export function normalizeDeepSeekSearchResponse(
  payload: unknown
): WebSearchResult {
  if (!payload || typeof payload !== "object") {
    throw new WebError(
      "WEB_PROVIDER_ERROR",
      "web search provider returned a non-object response"
    );
  }
  const response = payload as ResponseLike;
  if (Array.isArray(response.sources)) {
    return {
      sources: normalizeSources(response.sources),
      truncated: false,
    };
  }
  const blocks = response.content ?? [];
  const resultBlocks = blocks.filter(
    (block) => block.type === "web_search_tool_result"
  );
  if (resultBlocks.length === 0) {
    throw new WebError(
      "WEB_PROVIDER_ERROR",
      "web search provider returned no web_search_tool_result blocks"
    );
  }
  const citationSnippets = new Map<string, string>();
  const textParts: string[] = [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    if (typeof block.text === "string" && block.text.length > 0) {
      textParts.push(block.text);
    }
    for (const citation of block.citations ?? []) {
      const url = citation.url;
      const text = citation.cited_text;
      if (
        typeof url === "string" &&
        url.length > 0 &&
        typeof text === "string" &&
        text.length > 0 &&
        !citationSnippets.has(url)
      ) {
        citationSnippets.set(url, text);
      }
    }
  }
  const items = resultBlocks.flatMap((block) => block.content ?? []);
  const sources: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.type !== undefined && item.type !== "web_search_result") continue;
    const url = item.url;
    if (typeof url !== "string" || url.length === 0 || seen.has(url)) continue;
    seen.add(url);
    const snippet =
      typeof item.snippet === "string" && item.snippet.length > 0
        ? item.snippet
        : citationSnippets.get(url);
    sources.push({
      url,
      ...(typeof item.title === "string" && item.title.length > 0
        ? { title: item.title }
        : {}),
      ...(snippet !== undefined && snippet.length > 0 ? { snippet } : {}),
      ...(typeof item.page_age === "string" && item.page_age.length > 0
        ? { publishedAt: item.page_age }
        : {}),
    });
  }
  const content = textParts.join("\n\n").trim();
  return {
    ...(content.length > 0 ? { content } : {}),
    sources,
    truncated: false,
  };
}

function normalizeSources(items: ResultItemLike[]): WebSearchSource[] {
  const sources: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const url = item.url;
    if (typeof url !== "string" || url.length === 0 || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      url,
      ...(typeof item.title === "string" && item.title.length > 0
        ? { title: item.title }
        : {}),
      ...(typeof item.snippet === "string" && item.snippet.length > 0
        ? { snippet: item.snippet }
        : {}),
      ...(typeof item.page_age === "string" && item.page_age.length > 0
        ? { publishedAt: item.page_age }
        : {}),
    });
  }
  return sources;
}

function isDispatchable(baseURL: string): boolean {
  if (!URL.canParse(baseURL)) return false;
  const url = new URL(baseURL);
  return url.username.length === 0 && url.password.length === 0;
}
