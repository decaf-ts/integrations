// Centralized outbound (egress) policy for every server-side fetcher in the
// package. A workflow/node input must never be able to widen this policy: the
// only opt-in is a trusted/host-provided `allowPrivateHosts` (an operator seam),
// and the default blocks loopback, RFC1918, link-local, CGNAT, multicast,
// reserved, and cloud-metadata destinations.
//
// `egressFetch` resolves the destination itself, rejects a host that resolves
// to any blocked address, and pins the validated address for the connection so
// a DNS-rebinding response cannot move the socket to a private IP after the
// check. Every redirect hop runs the same validation before it is requested.

import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
} from "node:zlib";

import { isBlockedAddress, isBlockedHostname, isExactAllowedHost } from "./allowlist";
import { WebError } from "./errors";

/** A resolved destination address. */
export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Pluggable DNS resolver (defaults to `node:dns`); injectable for tests. */
export type ResolveHost = (
  hostname: string
) => Promise<readonly ResolvedAddress[]>;

/**
 * Egress policy. `allowPrivateHosts` is a trusted/operator switch and must
 * never be sourced from tenant workflow input.
 */
export interface EgressPolicy {
  allowPrivateHosts?: boolean;
  allowlist?: readonly string[];
  resolveHost?: ResolveHost;
}

/** A URL validated against the egress policy, with its pinned address. */
export interface EgressTarget {
  url: URL;
  address: string;
  family: number;
  addresses: ResolvedAddress[];
}

/** Options for {@link egressFetch}. */
export interface EgressFetchOptions extends EgressPolicy {
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
}

/** Result of {@link egressFetch}: the final response and the final URL. */
export interface EgressFetchResult {
  response: Response;
  url: URL;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The default DNS resolver (all A/AAAA records). */
export const defaultResolveHost: ResolveHost = async (
  hostname: string
): Promise<readonly ResolvedAddress[]> => {
  const records = await new Promise<ReadonlyArray<{ address: string; family: number }>>(
    (resolve, reject) => {
      dnsLookup(
        hostname,
        { all: true, verbatim: true },
        (error, addresses) => {
          if (error) reject(error);
          else resolve(addresses);
        }
      );
    }
  );
  return records.map((record) => ({
    address: record.address,
    family: record.family,
  }));
};

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * Validates a URL statically (scheme, credentials, literal/known blocked
 * hosts). DNS is validated by {@link resolveEgressTarget}.
 */
export function assertEgressUrl(
  rawUrl: unknown,
  policy: EgressPolicy = {}
): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new WebError("WEB_INVALID_URL", "egress requires a url string");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (error: unknown) {
    throw new WebError("WEB_INVALID_URL", `invalid url "${rawUrl}"`, {
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebError(
      "WEB_INVALID_URL",
      `only http(s) urls are supported, got "${url.protocol}"`
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError("WEB_BLOCKED_URL", "credentials in urls are not allowed");
  }
  if (
    policy.allowPrivateHosts !== true &&
    isBlockedHostname(url.hostname) &&
    !isExactAllowedHost(url.hostname, policy.allowlist ?? [])
  ) {
    throw new WebError(
      "WEB_BLOCKED_URL",
      `egress host "${stripBrackets(url.hostname)}" is a private, loopback, link-local, or metadata destination and is not explicitly allowed`,
      { details: { host: stripBrackets(url.hostname) } }
    );
  }
  return url;
}

/**
 * Resolves a hostname and, unless the policy allows private hosts, rejects a
 * destination that resolves to any blocked address. Returns every resolved
 * address so the caller can pin one.
 */
export async function resolveEgressAddresses(
  hostname: string,
  policy: EgressPolicy = {}
): Promise<ResolvedAddress[]> {
  const host = stripBrackets(hostname).toLowerCase();
  const literal = isIP(host);
  const addresses: ResolvedAddress[] =
    literal !== 0
      ? [{ address: host, family: literal }]
      : (await (policy.resolveHost ?? defaultResolveHost)(host)).map(
          (address) => ({ address: address.address, family: address.family })
        );
  if (addresses.length === 0) {
    throw new WebError(
      "WEB_PROVIDER_ERROR",
      `egress host "${host}" did not resolve to any address`
    );
  }
  if (policy.allowPrivateHosts !== true) {
    for (const entry of addresses) {
      if (
        isBlockedAddress(entry.address) &&
        !isExactAllowedHost(host, policy.allowlist ?? [])
      ) {
        throw new WebError(
          "WEB_BLOCKED_URL",
          `egress host "${host}" resolves to blocked address "${entry.address}"`,
          { details: { host, address: entry.address } }
        );
      }
    }
  }
  return addresses;
}

/**
 * Resolves a URL and pins the first validated address. Throws before any
 * connection is attempted when the destination is blocked.
 */
export async function resolveEgressTarget(
  rawUrl: string | URL,
  policy: EgressPolicy = {}
): Promise<EgressTarget> {
  const url = assertEgressUrl(
    typeof rawUrl === "string" ? rawUrl : rawUrl.toString(),
    policy
  );
  const addresses = await resolveEgressAddresses(url.hostname, policy);
  const chosen = addresses[0];
  return {
    url,
    address: chosen.address,
    family: chosen.family,
    addresses,
  };
}

function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

type HeadersSource = ConstructorParameters<typeof Headers>[0];

function headersOf(init: RequestInit): Headers {
  return new Headers((init.headers ?? {}) as HeadersSource);
}

function nodeHeaders(headers: Headers): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function lookupFor(
  target: EgressTarget
): (
  hostname: string,
  options: unknown,
  callback: (...args: unknown[]) => void
) => void {
  return (
    _hostname: string,
    options: unknown,
    callback: (...args: unknown[]) => void
  ): void => {
    const all =
      typeof options === "object" && options !== null && "all" in options
        ? (options as { all?: boolean }).all === true
        : false;
    if (all) {
      callback(null, [
        { address: target.address, family: target.family },
      ]);
    } else {
      callback(null, target.address, target.family);
    }
  };
}

function waitForDrain(request: {
  once(event: "drain", listener: () => void): unknown;
}): Promise<void> {
  return new Promise((resolve) => request.once("drain", resolve));
}

async function writeRequestBody(
  request: {
    write(chunk: unknown): boolean;
    end(chunk?: unknown): void;
  },
  body: RequestInit["body"]
): Promise<void> {
  if (body === undefined || body === null) {
    request.end();
    return;
  }
  if (typeof body === "string") {
    request.end(body);
    return;
  }
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) {
    request.end(body);
    return;
  }
  if (body instanceof Uint8Array) {
    request.end(body);
    return;
  }
  if (body instanceof ArrayBuffer) {
    request.end(new Uint8Array(body));
    return;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { getReader?: unknown }).getReader === "function"
  ) {
    const reader = (
      body as ReadableStream<Uint8Array>
    ).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      if (!request.write(value)) await waitForDrain(request as never);
    }
    request.end();
    return;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] ===
      "function"
  ) {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      if (!request.write(chunk)) await waitForDrain(request as never);
    }
    request.end();
    return;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    typeof (body as Blob).arrayBuffer === "function"
  ) {
    request.end(new Uint8Array(await (body as Blob).arrayBuffer()));
    return;
  }
  request.end(String(body));
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // a redirect/abort body that cannot be cancelled is not a failure
  }
}

function decodeStream(
  response: IncomingMessage,
  encoding: string
): Readable | undefined {
  const value = encoding.trim().toLowerCase();
  if (value === "" || value === "identity") return undefined;
  if (value === "gzip" || value === "x-gzip") return response.pipe(createGunzip());
  if (value === "deflate") return response.pipe(createInflate());
  if (value === "br") return response.pipe(createBrotliDecompress());
  return undefined;
}

function adjustRedirectRequest(
  request: RequestInit,
  status: number
): RequestInit {
  const method = (request.method ?? "GET").toUpperCase();
  if (
    status === 303 ||
    ((status === 301 || status === 302) && method === "POST")
  ) {
    const headers = headersOf(request);
    headers.delete("content-type");
    headers.delete("content-length");
    return { ...request, method: "GET", body: undefined, headers };
  }
  return request;
}

/**
 * Performs a single request against a pinned target. Redirects are not
 * followed here; {@link egressFetch} handles them with revalidation.
 */
async function pinnedFetch(
  target: EgressTarget,
  init: RequestInit
): Promise<Response> {
  const { url } = target;
  const method = (init.method ?? "GET").toUpperCase();
  const headers = nodeHeaders(headersOf(init));
  if (headers["host"] === undefined) headers["host"] = url.host;
  const hasBody = method !== "GET" && method !== "HEAD";
  const options = {
    protocol: url.protocol,
    host: stripBrackets(url.hostname),
    hostname: stripBrackets(url.hostname),
    port: url.port
      ? Number(url.port)
      : url.protocol === "https:"
        ? 443
        : 80,
    path: `${url.pathname}${url.search}`,
    method,
    headers,
    lookup: lookupFor(target),
    ...(url.protocol === "https:"
      ? { servername: stripBrackets(url.hostname) }
      : {}),
  };
  const requestImpl = url.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise<Response>((resolve, reject) => {
    const request = requestImpl(options as never, (response: IncomingMessage) => {
      const status = response.statusCode ?? 0;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) {
          for (const entry of value) responseHeaders.append(key, entry);
        } else if (value !== undefined) {
          responseHeaders.set(key, value);
        }
      }
      const noBody = method === "HEAD" || status === 204 || status === 304;
      const decoded = noBody
        ? undefined
        : decodeStream(response, String(response.headers["content-encoding"] ?? ""));
      if (decoded !== undefined) {
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }
      const stream = noBody
        ? null
        : (Readable.toWeb(decoded ?? response) as unknown as ReadableStream<Uint8Array>);
      resolve(
        new Response(stream, {
          status,
          statusText: response.statusMessage ?? "",
          headers: responseHeaders,
        })
      );
    });
    request.on("error", reject);
    const signal = init.signal;
    const onAbort = (): void => {
      request.destroy(new Error("egress request aborted"));
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    request.on("close", () => signal?.removeEventListener("abort", onAbort));
    void writeRequestBody(
      request as unknown as {
        write(chunk: unknown): boolean;
        end(chunk?: unknown): void;
      },
      hasBody ? init.body : undefined
    ).catch((error: unknown) => {
      request.destroy(error instanceof Error ? error : new Error(String(error)));
      reject(error);
    });
  });
}

/** Operator switch for reaching private destinations from node transports. */
export const EGRESS_ALLOW_PRIVATE_HOSTS_ENV = "DECAF_EGRESS_ALLOW_PRIVATE_HOSTS";

/**
 * Reads the operator-controlled private-egress switch. This is an
 * environment/host decision, never a workflow/node input.
 */
export function allowPrivateEgressFromEnvironment(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env[EGRESS_ALLOW_PRIVATE_HOSTS_ENV];
  return value === "1" || value?.toLowerCase() === "true";
}

/**
 * Performs a single request under the egress policy without following
 * redirects. The destination is validated and, for the default transport,
 * DNS-resolved and pinned before the connection. A trusted injected
 * `fetchImpl` is used as-is (already statically validated).
 */
export async function egressFetchOnce(
  input: string | URL,
  init: RequestInit = {},
  options: EgressFetchOptions = {}
): Promise<EgressFetchResult> {
  const { fetchImpl, ...policy } = options;
  const url = assertEgressUrl(
    typeof input === "string" ? input : input.toString(),
    policy
  );
  if (fetchImpl) {
    return {
      response: await fetchImpl(url.toString(), {
        ...init,
        redirect: "manual",
      }),
      url,
    };
  }
  const target = await resolveEgressTarget(url, policy);
  return { response: await pinnedFetch(target, init), url };
}

/**
 * Fetches a URL under the egress policy. The destination is validated (and,
 * for the default transport, DNS-resolved and pinned) before the first request
 * and again before every redirect hop. When a trusted `fetchImpl` is injected
 * the connection is the caller's, but every hop is still statically validated.
 */
export async function egressFetch(
  input: string | URL,
  init: RequestInit = {},
  options: EgressFetchOptions = {}
): Promise<EgressFetchResult> {
  const { fetchImpl, maxRedirects = 5, ...policy } = options;
  let current = assertEgressUrl(
    typeof input === "string" ? input : input.toString(),
    policy
  );
  let request: RequestInit = init;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const { response } = await egressFetchOnce(current, request, {
      ...policy,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    if (!isRedirectStatus(response.status)) {
      return { response, url: current };
    }
    const location = response.headers?.get?.("location") ?? null;
    if (!location) return { response, url: current };
    if (hop === maxRedirects) {
      await cancelBody(response);
      throw new WebError(
        "WEB_REDIRECT_BLOCKED",
        `egress exceeded the maximum of ${maxRedirects} redirects`
      );
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch (error: unknown) {
      await cancelBody(response);
      throw new WebError(
        "WEB_INVALID_URL",
        `invalid redirect location "${location}"`,
        { cause: error }
      );
    }
    next = assertEgressUrl(next.toString(), policy);
    await cancelBody(response);
    request = adjustRedirectRequest(request, response.status);
    current = next;
  }
  throw new WebError(
    "WEB_REDIRECT_BLOCKED",
    `egress exceeded the maximum of ${maxRedirects} redirects`
  );
}
