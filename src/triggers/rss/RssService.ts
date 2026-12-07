import { BadRequestError } from "@decaf-ts/db-decorators";
import {
  allowPrivateEgressFromEnvironment,
  egressFetch,
} from "../../web/egress";
import { WebError } from "../../web/errors";
import { parseXml, type XmlNode } from "./xml";

export interface FeedEnclosure {
  url: string;
  type?: string;
  length?: number;
}

export interface FeedItem {
  id?: string;
  title?: string;
  link?: string;
  description?: string;
  content?: string;
  author?: string;
  publishedAt?: string;
  updatedAt?: string;
  categories: string[];
  enclosures: FeedEnclosure[];
  raw?: Record<string, string>;
}

export interface Feed {
  title?: string;
  link?: string;
  description?: string;
  language?: string;
  generator?: string;
  updatedAt?: string;
  items: FeedItem[];
}

export interface RssServiceConfig {
  url?: string;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
}

export interface RssServiceOptions {
  fetch?: typeof fetch;
  allowPrivateHosts?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function childOf(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((child) => localName(child.name) === name);
}

function childrenOf(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => localName(child.name) === name);
}

function textOf(node: XmlNode, name: string): string | undefined {
  const child = childOf(node, name);
  const value = child?.text?.trim();
  return value && value.length > 0 ? value : undefined;
}

function toDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function rssItem(node: XmlNode): FeedItem {
  const guid = textOf(node, "guid");
  const link = textOf(node, "link");
  const categories = childrenOf(node, "category")
    .map((category) => category.text.trim())
    .filter((category) => category.length > 0);
  const enclosures = childrenOf(node, "enclosure")
    .map((enclosure) => ({
      url: enclosure.attributes["url"] ?? "",
      type: enclosure.attributes["type"],
      length: enclosure.attributes["length"]
        ? Number(enclosure.attributes["length"])
        : undefined,
    }))
    .filter((enclosure) => enclosure.url.length > 0);
  return {
    id: guid ?? link,
    title: textOf(node, "title"),
    link,
    description: textOf(node, "description"),
    content: textOf(node, "encoded") ?? textOf(node, "content"),
    author: textOf(node, "creator") ?? textOf(node, "author"),
    publishedAt: toDate(textOf(node, "pubDate") ?? textOf(node, "date")),
    updatedAt: toDate(textOf(node, "updated")),
    categories,
    enclosures,
  };
}

function atomLink(node: XmlNode): string | undefined {
  const links = childrenOf(node, "link");
  if (links.length === 0) return undefined;
  const alternate = links.find(
    (link) =>
      link.attributes["rel"] === undefined || link.attributes["rel"] === "alternate"
  );
  return alternate?.attributes["href"] ?? links[0]?.attributes["href"];
}

function atomItem(node: XmlNode): FeedItem {
  const author = childOf(node, "author");
  const categories = childrenOf(node, "category")
    .map((category) => category.attributes["term"] ?? category.text.trim())
    .filter((category) => category.length > 0);
  return {
    id: textOf(node, "id"),
    title: textOf(node, "title"),
    link: atomLink(node),
    description: textOf(node, "summary"),
    content: textOf(node, "content") ?? textOf(node, "summary"),
    author: author
      ? (textOf(author, "name") ?? author.text.trim()) || undefined
      : undefined,
    publishedAt: toDate(textOf(node, "published")),
    updatedAt: toDate(textOf(node, "updated")),
    categories,
    enclosures: [],
  };
}

export class RssService {
  private readonly config: RssServiceConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly injectedFetch: boolean;
  private readonly allowPrivateHosts: boolean;

  constructor(config: RssServiceConfig = {}, options: RssServiceOptions = {}) {
    this.config = config;
    this.injectedFetch = options.fetch !== undefined;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.allowPrivateHosts =
      options.allowPrivateHosts === true ||
      allowPrivateEgressFromEnvironment();
  }

  parse(source: string): Feed {
    let root: XmlNode;
    try {
      root = parseXml(source);
    } catch (error) {
      throw new BadRequestError(
        `RSS feed XML could not be parsed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    const kind = localName(root.name);
    if (kind === "feed") {
      return {
        title: textOf(root, "title"),
        link: atomLink(root),
        description: textOf(root, "subtitle"),
        language: root.attributes["xml:lang"],
        generator: textOf(root, "generator"),
        updatedAt: toDate(textOf(root, "updated")),
        items: childrenOf(root, "entry").map(atomItem),
      };
    }
    if (kind === "RDF") {
      const channel = childOf(root, "channel");
      return {
        title: channel ? textOf(channel, "title") : textOf(root, "title"),
        link: channel ? textOf(channel, "link") : textOf(root, "link"),
        description: channel
          ? textOf(channel, "description")
          : textOf(root, "description"),
        items: childrenOf(root, "item").map(rssItem),
      };
    }
    const channel = childOf(root, "channel");
    if (kind !== "rss" || !channel) {
      throw new BadRequestError(
        `XML root <${root.name}> is not an RSS channel, RDF feed, or Atom feed`
      );
    }
    return {
      title: textOf(channel, "title"),
      link: textOf(channel, "link"),
      description: textOf(channel, "description"),
      language: textOf(channel, "language"),
      generator: textOf(channel, "generator"),
      updatedAt: toDate(textOf(channel, "lastBuildDate")),
      items: childrenOf(channel, "item").map(rssItem),
    };
  }

  async fetchFeed(url?: string): Promise<Feed> {
    const target = url ?? this.config.url;
    if (!target) {
      throw new BadRequestError("RSS service requires a feed URL");
    }
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new BadRequestError(`RSS feed URL '${target}' is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BadRequestError(
        `RSS feed URL must use http or https, got '${parsed.protocol}'`
      );
    }
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = this.config.maxBytes ?? DEFAULT_MAX_BYTES;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      const result = await egressFetch(
        parsed,
        {
          method: "GET",
          headers: {
            accept:
              "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
            ...(this.config.headers ?? {}),
          },
          signal: controller.signal,
        },
        {
          ...(this.injectedFetch ? { fetchImpl: this.fetchImpl } : {}),
          allowPrivateHosts: this.allowPrivateHosts,
          maxRedirects: 5,
        }
      );
      response = result.response;
    } catch (error) {
      if (error instanceof WebError) {
        throw new BadRequestError(error.message);
      }
      throw new BadRequestError(
        `RSS feed request failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new BadRequestError(
        `RSS feed request failed with HTTP ${response.status}`
      );
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new BadRequestError(
        `RSS feed is ${declared} bytes, above the ${maxBytes}-byte limit`
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new BadRequestError(
        `RSS feed is ${bytes.byteLength} bytes, above the ${maxBytes}-byte limit`
      );
    }
    return this.parse(bytes.toString("utf8"));
  }
}
