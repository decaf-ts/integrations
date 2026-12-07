import {
  assertAllowedUrl,
  assertRedirectAllowed,
  normalizeAllowlist,
  type UrlPolicyOptions,
} from "../allowlist";
import { resolveEgressTarget } from "../egress";
import { WebError } from "../errors";
import type {
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
} from "../types";

export interface HttpFetchProviderOptions extends UrlPolicyOptions {
  id?: string;
  title?: string;
  description?: string;
  allowlist?: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_HTTP_FETCH_CONFIG = {
  timeoutMs: 30_000,
  maxBytes: 1_048_576,
  maxRedirects: 5,
  userAgent: "decaf-ts-harness-web/1.0 (+https://github.com/decaf-ts)",
};

export class HttpFetchProvider implements WebFetchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;

  private readonly allowlist: readonly string[];
  private readonly allowPrivateHosts: boolean;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly injectedFetch: boolean;

  constructor(options: HttpFetchProviderOptions = {}) {
    this.id = options.id ?? "http";
    if (options.title !== undefined) this.title = options.title;
    if (options.description !== undefined)
      this.description = options.description;
    this.allowlist = normalizeAllowlist(options.allowlist);
    this.allowPrivateHosts = options.allowPrivateHosts === true;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_FETCH_CONFIG.timeoutMs;
    this.maxBytes = options.maxBytes ?? DEFAULT_HTTP_FETCH_CONFIG.maxBytes;
    this.maxRedirects =
      options.maxRedirects ?? DEFAULT_HTTP_FETCH_CONFIG.maxRedirects;
    this.userAgent = options.userAgent ?? DEFAULT_HTTP_FETCH_CONFIG.userAgent;
    this.injectedFetch = options.fetchImpl !== undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  available(): boolean {
    return true;
  }

  async fetch(
    request: WebFetchRequest,
    signal?: AbortSignal
  ): Promise<WebFetchResult> {
    if (signal?.aborted) {
      throw new WebError("WEB_ABORTED", "web fetch aborted", {
        cause: signal.reason,
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const abort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await this.follow(request.url, controller.signal);
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        if (signal?.aborted) {
          throw new WebError("WEB_ABORTED", "web fetch aborted", {
            cause: signal.reason ?? error,
          });
        }
        throw new WebError(
          "WEB_FETCH_TIMEOUT",
          `web fetch timed out after ${this.timeoutMs}ms`,
          { cause: error }
        );
      }
      if (error instanceof WebError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new WebError("WEB_PROVIDER_ERROR", `web fetch failed: ${detail}`, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  private async follow(
    initialUrl: string,
    signal: AbortSignal
  ): Promise<WebFetchResult> {
    let currentUrl = assertAllowedUrl(initialUrl, this.allowlist, {
      allowPrivateHosts: this.allowPrivateHosts,
    });
    let redirectsFollowed = 0;

    for (;;) {
      if (!this.injectedFetch) {
        await resolveEgressTarget(currentUrl, {
          allowPrivateHosts: this.allowPrivateHosts,
          allowlist: this.allowlist,
        });
      }
      const response = await this.requestOnce(currentUrl, signal);
      if (isRedirectStatus(response.status)) {
        const location = response.headers.get("location");
        if (location !== null) {
          if (redirectsFollowed >= this.maxRedirects) {
            await cancelBody(response);
            throw new WebError(
              "WEB_REDIRECT_BLOCKED",
              `exceeded the maximum of ${this.maxRedirects} redirects`
            );
          }
          let target: URL;
          try {
            target = new URL(location, currentUrl);
          } catch (error: unknown) {
            await cancelBody(response);
            throw new WebError(
              "WEB_PROVIDER_ERROR",
              `invalid redirect location "${location}"`,
              { cause: error }
            );
          }
          let validated: URL;
          try {
            validated = assertRedirectAllowed(target, this.allowlist, {
              allowPrivateHosts: this.allowPrivateHosts,
            });
          } catch (error: unknown) {
            await cancelBody(response);
            if (error instanceof WebError) {
              throw new WebError(
                "WEB_REDIRECT_BLOCKED",
                `redirect target blocked: ${error.message}`,
                { cause: error }
              );
            }
            throw error;
          }
          await cancelBody(response);
          currentUrl = validated;
          redirectsFollowed += 1;
          continue;
        }
      }
      return await this.readBody(response, currentUrl);
    }
  }

  private async requestOnce(url: URL, signal: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": this.userAgent,
          accept:
            "text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8",
        },
        signal,
      });
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new WebError("WEB_PROVIDER_ERROR", `web fetch failed: ${detail}`, {
        cause: error,
      });
    }
  }

  private async readBody(
    response: Response,
    finalUrl: URL
  ): Promise<WebFetchResult> {
    const contentType = response.headers.get("content-type");
    const kind = classifyContentType(contentType);
    if (kind === undefined) {
      await cancelBody(response);
      throw new WebError(
        "WEB_UNSUPPORTED_CONTENT_TYPE",
        `unsupported content type "${contentType ?? "unknown"}"`
      );
    }
    const { bytes, truncated } = await this.readCapped(response);
    const content = new TextDecoder("utf-8").decode(bytes);
    const body: WebFetchBody = { kind, content };
    return {
      url: finalUrl.toString(),
      statusCode: response.status,
      statusText: response.statusText,
      contentType,
      body,
      truncated,
    };
  }

  private async readCapped(
    response: Response
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const declared = response.headers.get("content-length");
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > this.maxBytes) {
        await cancelBody(response);
        throw new WebError(
          "WEB_FETCH_TOO_LARGE",
          `response exceeds the maximum of ${this.maxBytes} bytes`
        );
      }
    }
    if (response.body === null) {
      return { bytes: new Uint8Array(0), truncated: false };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = this.maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          truncated = true;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes, truncated };
  }
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export function classifyContentType(
  contentType: string | null
): "html" | "text" | undefined {
  if (contentType === null || contentType.trim().length === 0) return "text";
  const mime = contentType.replace(/;.*$/s, "").trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime.startsWith("text/")) return "text";
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  ) {
    return "text";
  }
  return undefined;
}
