import { isIP } from "node:net";
import { WebError } from "./errors";

export interface UrlPolicyOptions {
  allowPrivateHosts?: boolean;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "kubernetes.default",
  "kubernetes.default.svc",
]);

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["255.255.255.255", 32],
];

export function normalizeAllowlist(
  allowlist: readonly string[] | undefined | null
): string[] {
  if (!allowlist) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of Array.from(allowlist)) {
    if (typeof entry !== "string") continue;
    const value = entry.trim().toLowerCase();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}

export function isAllowedHost(
  hostname: string,
  allowlist: readonly string[]
): boolean {
  const host = normalizeHost(hostname);
  return allowlist.some((entry) => {
    const value = entry.trim().toLowerCase();
    if (!value) return false;
    if (value.startsWith("*.")) {
      const suffix = value.slice(2);
      return host === suffix || host.endsWith(`.${suffix}`);
    }
    return host === value;
  });
}

export function isExactAllowedHost(
  hostname: string,
  allowlist: readonly string[]
): boolean {
  const host = normalizeHost(hostname);
  return allowlist.some((entry) => {
    const value = entry.trim().toLowerCase();
    return value.length > 0 && !value.startsWith("*.") && host === value;
  });
}

export function isBlockedAddress(address: string): boolean {
  const value = normalizeHost(address);
  if (isIP(value) === 4) return isPrivateIpv4(value);
  if (isIP(value) === 6) return isPrivateIpv6(value);
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith(".localhost")) return true;
  if (isIP(host) !== 0) return isBlockedAddress(host);
  return false;
}

export function assertAllowedUrl(
  rawUrl: unknown,
  allowlist: readonly string[],
  options: UrlPolicyOptions = {}
): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new WebError("WEB_INVALID_URL", "web fetch requires a url string");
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
    throw new WebError(
      "WEB_BLOCKED_URL",
      "credentials in urls are not allowed"
    );
  }
  const host = normalizeHost(url.hostname);
  if (!isAllowedHost(host, allowlist)) {
    throw new WebError(
      "WEB_BLOCKED_URL",
      `web fetch host "${host}" is not in the configured allowlist`,
      { details: { host, allowlist: [...allowlist] } }
    );
  }
  if (
    options.allowPrivateHosts !== true &&
    isBlockedHostname(host) &&
    !isExactAllowedHost(host, allowlist)
  ) {
    throw new WebError(
      "WEB_BLOCKED_URL",
      `web fetch host "${host}" is a private, loopback, or link-local destination and is not explicitly allowlisted`,
      { details: { host } }
    );
  }
  return url;
}

export function assertRedirectAllowed(
  target: URL,
  allowlist: readonly string[],
  options: UrlPolicyOptions = {}
): URL {
  return assertAllowedUrl(target.toString(), allowlist, options);
}

function normalizeHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function isPrivateIpv4(address: string): boolean {
  const value = ipv4ToNumber(address);
  if (value === null) return true;
  return PRIVATE_IPV4_RANGES.some(([base, bits]) => {
    const baseValue = ipv4ToNumber(base);
    if (baseValue === null) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
  });
}

function ipv4ToNumber(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    result = (result << 8) + octet;
  }
  return result >>> 0;
}

function isPrivateIpv6(address: string): boolean {
  const value = canonicalIpv6(address);
  if (value === null) return true;
  if (value === "::1" || value === "::") return true;
  if (value.startsWith("::ffff:")) {
    const mapped = decodeMappedIpv4(value.slice("::ffff:".length));
    return mapped === null ? true : isPrivateIpv4(mapped);
  }
  const groups = expandIpv6(value);
  // Added because it caused a problem in @decaf-ts/harness: the egress policy of
  // its provider connections accepted a link-local metadata address in these forms.
  if (embeddedIpv4(groups).some(isPrivateIpv4)) return true;
  const [first, second, third] = groups;
  // Local-use NAT64 (64:ff9b:1::/48): the operator picks where the IPv4 address
  // sits, so it cannot be read reliably and the whole range counts as private.
  if (first === 0x64 && second === 0xff9b && third === 1) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  // Deprecated IPv6 site-local fec0::/10.
  if ((first & 0xffc0) === 0xfec0) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && second === 0x0db8) return true;
  return false;
}

/** Lower-case, compressed, hexadecimal form without the zone id. */
function canonicalIpv6(address: string): string | null {
  try {
    return normalizeHost(new URL(`http://[${address.split("%")[0]}]/`).hostname);
  } catch {
    return null;
  }
}

/** The eight 16-bit groups of a canonical IPv6 address. */
function expandIpv6(canonical: string): number[] {
  const [head, tail] = canonical
    .split("::")
    .map((part) => (part ? part.split(":") : []));
  const rest = tail ?? [];
  const zeros = new Array<string>(8 - head.length - rest.length).fill("0");
  return [...head, ...zeros, ...rest].map((group) => parseInt(group, 16));
}

/** Every IPv4 address that a transition format carries inside the groups. */
function embeddedIpv4(groups: readonly number[]): string[] {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const found: string[] = [];
  const middleIsZero = (g2 | g3 | g4 | g5) === 0;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && middleIsZero;
  const compatible = (g0 | g1) === 0 && middleIsZero;
  const isatap = (g4 === 0 || g4 === 0x0200) && g5 === 0x5efe;
  if (nat64 || compatible || isatap) found.push(groupsToIpv4(g6, g7));
  // 6to4
  if (g0 === 0x2002) found.push(groupsToIpv4(g1, g2));
  // Teredo stores the client address inverted
  if (g0 === 0x2001 && g1 === 0) {
    found.push(groupsToIpv4(g6 ^ 0xffff, g7 ^ 0xffff));
  }
  return found;
}

function groupsToIpv4(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

function decodeMappedIpv4(rest: string): string | null {
  const groups = rest.split(":");
  if (groups.length !== 2) return null;
  return groupsToIpv4(parseInt(groups[0], 16), parseInt(groups[1], 16));
}
