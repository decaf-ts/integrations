import { createHash, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { SearchBinaryMissingError } from "./errors";
import type { RipgrepBinaryOptions } from "./types";

const MAX_ANCESTOR_LOOKUPS = 12;
const MAX_REDIRECTS = 5;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

/**
 * @description Pinned ripgrep release version managed by the filesystem search module.
 * @summary Version string of the ripgrep release whose archive and executable
 * SHA-256 digests are recorded in {@link RIPGREP_RELEASES}. It is embedded in
 * the cache path (`.../ripgrep/<version>/<platform>-<arch>/<executable>`) and
 * is never discovered from a host-installed `rg` binary.
 * @constant
 * @type {string}
 * @memberOf module:integrations
 */
export const RIPGREP_VERSION = "15.2.0";

/**
 * @description Pinned release metadata for one supported ripgrep target.
 * @summary Describes one `<platform>-<arch>` entry in {@link RIPGREP_RELEASES}:
 * the official GitHub archive URL, the pinned SHA-256 digests of both the
 * archive and the extracted executable, and the exact executable path inside
 * the archive.
 * @interface RipgrepRelease
 * @memberOf module:integrations
 */
export interface RipgrepRelease {
  /** Node platform identifier targeted by the release (for example `"linux"`). */
  platform: NodeJS.Platform;
  /** Node architecture identifier targeted by the release (for example `"x64"`). */
  arch: string;
  /** HTTPS URL of the official release archive on GitHub. */
  archiveUrl: string;
  /** Lowercase hex SHA-256 digest expected for the downloaded archive. */
  archiveSha256: string;
  /** Exact entry path of the ripgrep executable inside the release archive. */
  archiveBinaryPath: string;
  /** Lowercase hex SHA-256 digest expected for the extracted executable. */
  binarySha256: string;
}

/**
 * @description Pinned ripgrep release metadata keyed by `<platform>-<arch>`.
 * @summary Maps each supported target key produced by
 * {@link ripgrepPlatformKey} to its {@link RipgrepRelease}. Currently only
 * `linux-x64` (`ripgrep 15.2.0`, `x86_64-unknown-linux-musl`) is registered.
 * Targets absent from this map fail closed with `SEARCH_BINARY_MISSING` rather
 * than falling back to a host-installed `rg`.
 * @constant
 * @type {Readonly<Record<string, RipgrepRelease>>}
 * @memberOf module:integrations
 */
export const RIPGREP_RELEASES: Readonly<Record<string, RipgrepRelease>> = {
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    archiveUrl:
      "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz",
    archiveSha256:
      "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
    archiveBinaryPath: "ripgrep-15.2.0-x86_64-unknown-linux-musl/rg",
    binarySha256:
      "e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849",
  },
};

/**
 * @description Options for resolving or downloading a verified ripgrep binary.
 * @summary Extends {@link RipgrepBinaryOptions} with download controls. A
 * missing local binary triggers an on-demand verified download unless
 * `download` is `false` or `DECAF_RIPGREP_DOWNLOAD=0`.
 * @interface RipgrepEnsureOptions
 * @extends RipgrepBinaryOptions
 * @memberOf module:integrations
 */
export interface RipgrepEnsureOptions extends RipgrepBinaryOptions {
  /** Whether on-demand downloading is allowed (default `true`); `false` fails closed when no local binary exists. */
  download?: boolean;
  /** Total download deadline in milliseconds (default `60000`). */
  timeoutMs?: number;
  /** Custom archive reader used instead of the built-in HTTPS fetcher; the returned bytes are still checksum-verified. */
  readArchive?: (url: string) => Promise<Buffer>;
}

/**
 * @description Builds the `<platform>-<arch>` lookup key for ripgrep targets.
 * @summary Combines the Node platform and architecture identifiers into the key
 * used to index {@link RIPGREP_RELEASES} and to locate the on-disk cache path.
 * Defaults to the running process platform and architecture.
 * @param {NodeJS.Platform} [platform=process.platform] Platform identifier to encode.
 * @param {string} [arch=process.arch] Architecture identifier to encode.
 * @returns {string} The `<platform>-<arch>` target key.
 * @function ripgrepPlatformKey
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { ripgrepPlatformKey } from "@decaf-ts/integrations/fs/search";
 *
 * const key = ripgrepPlatformKey("linux", "x64"); // "linux-x64"
 * ```
 */
export function ripgrepPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  return `${platform}-${arch}`;
}

/**
 * @description Returns the ripgrep executable filename for a platform.
 * @summary Uses `rg.exe` on Windows (`win32`) and `rg` on every other platform.
 * @param {NodeJS.Platform} [platform=process.platform] Platform identifier to resolve.
 * @returns {string} The executable filename (`"rg.exe"` or `"rg"`).
 * @function ripgrepExecutableName
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { ripgrepExecutableName } from "@decaf-ts/integrations/fs/search";
 *
 * ripgrepExecutableName("win32"); // "rg.exe"
 * ripgrepExecutableName("linux"); // "rg"
 * ```
 */
export function ripgrepExecutableName(
  platform: NodeJS.Platform = process.platform
): string {
  return platform === "win32" ? "rg.exe" : "rg";
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function moduleDirectory(): string | undefined {
  return typeof __dirname !== "undefined" ? __dirname : undefined;
}

function addAncestors(target: Set<string>, start: string): void {
  let current = resolve(start);
  for (let depth = 0; depth < MAX_ANCESTOR_LOOKUPS; depth += 1) {
    target.add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function addResolvedPackageRoots(target: Set<string>): void {
  try {
    const localRequire = createRequire(
      join(process.cwd(), ".decaf-ripgrep-resolver.cjs")
    );
    const resolved = localRequire.resolve("@decaf-ts/integrations");
    addAncestors(target, dirname(resolved));
  } catch {
    // Not installed as a resolvable dependency (source checkout or a build
    // without a package copy); the filesystem walks below still apply.
  }
}

function candidatePaths(root: string, directory: string, executable: string): string[] {
  return [
    join(root, "assets", "ripgrep", directory, executable),
    join(root, "src", "assets", "ripgrep", directory, executable),
    join(root, "lib", "assets", "ripgrep", directory, executable),
    join(root, "dist", "assets", "ripgrep", directory, executable),
    join(root, "integrations", "src", "assets", "ripgrep", directory, executable),
    join(root, "node_modules", "@decaf-ts", "integrations", "assets", "ripgrep", directory, executable),
    join(root, "node_modules", "@decaf-ts", "integrations", "lib", "assets", "ripgrep", directory, executable),
    join(root, "node_modules", "@decaf-ts", "integrations", "dist", "assets", "ripgrep", directory, executable),
  ];
}

function cacheRoot(explicitCacheDir: string | undefined, env: NodeJS.ProcessEnv): string {
  if (typeof explicitCacheDir === "string" && explicitCacheDir.trim().length > 0) {
    return resolve(explicitCacheDir);
  }
  const configured = env.DECAF_RIPGREP_CACHE_DIR;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return resolve(configured);
  }
  const xdg = env.XDG_CACHE_HOME;
  if (typeof xdg === "string" && xdg.trim().length > 0) {
    return resolve(xdg);
  }
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return resolve(env.LOCALAPPDATA);
  }
  return join(homedir(), ".cache");
}

/**
 * @description Resolves the on-demand ripgrep cache path for a target.
 * @summary Resolves the cache root in priority order: explicit `cacheDir`,
 * `DECAF_RIPGREP_CACHE_DIR`, `XDG_CACHE_HOME`, `LOCALAPPDATA` on Windows, then
 * `~/.cache`. An explicit `cacheDir` and `DECAF_RIPGREP_CACHE_DIR` are treated
 * as trusted configuration. The path appends
 * `decaf-ts/ripgrep/<RIPGREP_VERSION>/<platform>-<arch>/<executable>` and is
 * only computed: nothing is created or checked here.
 * @param {RipgrepBinaryOptions} [options={}] Platform, architecture, environment, and cache-dir overrides.
 * @returns {string} Absolute path where a verified ripgrep executable is cached.
 * @function ripgrepCachePath
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { ripgrepCachePath } from "@decaf-ts/integrations/fs/search";
 *
 * const cachePath = ripgrepCachePath({ cacheDir: "/var/cache/decaf" });
 * // "/var/cache/decaf/decaf-ts/ripgrep/15.2.0/<platform>-<arch>/<executable>"
 * ```
 */
export function ripgrepCachePath(
  options: RipgrepBinaryOptions = {}
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const directory = ripgrepPlatformKey(platform, arch);
  const executable = ripgrepExecutableName(platform);
  return join(
    cacheRoot(options.cacheDir, env),
    "decaf-ts",
    "ripgrep",
    RIPGREP_VERSION,
    directory,
    executable
  );
}

function configuredBinaryOverride(
  options: RipgrepBinaryOptions
): string | undefined {
  const env = options.env ?? process.env;
  const override =
    options.binaryPath ??
    env.DECAF_RIPGREP_BINARY ??
    env.HARNESS_RIPGREP_BINARY;
  return typeof override === "string" && override.trim().length > 0
    ? resolve(override)
    : undefined;
}

/**
 * @description Locates an existing ripgrep executable without downloading one.
 * @summary Resolution order: a configured override (`options.binaryPath`,
 * `DECAF_RIPGREP_BINARY`, or `HARNESS_RIPGREP_BINARY`) is trusted and returned
 * as-is when it exists; otherwise packaged candidate locations under the
 * module, resolved package, `process.cwd()`, and `options.cwd` ancestors are
 * checked; finally the cached path from {@link ripgrepCachePath} is checked.
 * Packaged and cached candidates for a pinned target must match the pinned
 * executable SHA-256 in {@link RIPGREP_RELEASES}. The search module never falls
 * back to a host-installed `rg` on `PATH`. Fails closed with
 * {@link SearchBinaryMissingError} when no verified binary is found.
 * @param {RipgrepBinaryOptions} [options={}] Override, platform, architecture, directory, and environment options.
 * @returns {string} Absolute path to an existing, verified ripgrep executable.
 * @throws {SearchBinaryMissingError} When a configured override does not exist, a cached binary fails SHA-256 verification, or no packaged/cached executable is found.
 * @function resolveRipgrepBinary
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { resolveRipgrepBinary } from "@decaf-ts/integrations/fs/search";
 *
 * const binary = resolveRipgrepBinary({ binaryPath: "/opt/bin/rg" });
 * ```
 */
export function resolveRipgrepBinary(
  options: RipgrepBinaryOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const executable = ripgrepExecutableName(platform);
  const directory = ripgrepPlatformKey(platform, arch);
  const override = configuredBinaryOverride(options);
  if (override !== undefined) {
    if (!existsSync(override)) {
      throw new SearchBinaryMissingError(
        `configured ripgrep binary "${override}" does not exist`
      );
    }
    return override;
  }

  const release = RIPGREP_RELEASES[directory];
  const expectedBinarySha256 =
    release !== undefined && release.platform === platform
      ? release.binarySha256
      : undefined;

  const roots = new Set<string>();
  const moduleDir = moduleDirectory();
  if (moduleDir !== undefined) addAncestors(roots, moduleDir);
  addResolvedPackageRoots(roots);
  addAncestors(roots, process.cwd());
  if (options.cwd !== undefined) addAncestors(roots, options.cwd);

  for (const root of roots) {
    for (const candidate of candidatePaths(root, directory, executable)) {
      if (!isExecutableFile(candidate)) continue;
      if (fileMatchesChecksum(candidate, expectedBinarySha256)) return candidate;
    }
  }

  const cached = ripgrepCachePath(options);
  if (isExecutableFile(cached)) {
    if (fileMatchesChecksum(cached, expectedBinarySha256)) return cached;
    throw new SearchBinaryMissingError(
      `cached ripgrep executable "${cached}" failed SHA-256 verification for ripgrep ${RIPGREP_VERSION}; ` +
        `call ensureRipgrepBinary() to fetch a verified copy or set DECAF_RIPGREP_BINARY.`
    );
  }

  throw new SearchBinaryMissingError(
    `no packaged or cached ripgrep executable was found for "${directory}" (${executable}); ` +
      `call ensureRipgrepBinary() to fetch the verified ripgrep ${RIPGREP_VERSION} release, ` +
      `set DECAF_RIPGREP_BINARY, or provide a matching packaged binary under ` +
      `assets/ripgrep/${directory}/${executable}. ` +
      `The search module never falls back to a host-installed rg.`
  );
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function sha256Digest(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

function checksumMatches(data: Buffer, expectedSha256: string): boolean {
  const expected = expectedSha256.toLowerCase();
  if (!SHA256_HEX_PATTERN.test(expected)) return false;
  const expectedBytes = Buffer.from(expected, "hex");
  const actual = sha256Digest(data);
  return (
    actual.length === expectedBytes.length &&
    timingSafeEqual(actual, expectedBytes)
  );
}

function fileMatchesChecksum(
  candidate: string,
  expectedSha256: string | undefined
): boolean {
  if (expectedSha256 === undefined) return true;
  try {
    return checksumMatches(readFileSync(candidate), expectedSha256);
  } catch {
    return false;
  }
}

function verifyChecksum(
  data: Buffer,
  expectedSha256: string,
  label: string
): void {
  const expected = expectedSha256.toLowerCase();
  if (!SHA256_HEX_PATTERN.test(expected)) {
    throw new SearchBinaryMissingError(
      `refusing ${label}: invalid expected SHA-256 "${expectedSha256}"`
    );
  }
  if (!checksumMatches(data, expected)) {
    throw new SearchBinaryMissingError(
      `refusing ${label}: SHA-256 mismatch (expected ${expected}, got ${sha256Digest(
        data
      ).toString("hex")})`
    );
  }
}

/**
 * @description Safely extracts the ripgrep executable from a `.tar.gz` buffer.
 * @summary Inflates the gzip data with a 64 MiB uncompressed limit and scans the
 * tar headers with strict checksum, octal-size, and truncation checks. Only a
 * regular file whose normalized path exactly matches `binaryPath` is returned;
 * symlinks, hard links, and prefix mismatches are never extracted. Any gzip,
 * tar, size, or lookup failure throws {@link SearchBinaryMissingError}.
 * @param {Buffer} archive Raw gzip-compressed tar archive bytes.
 * @param {string} binaryPath Exact archive entry path of the executable to extract.
 * @returns {Buffer} A copy of the extracted executable bytes.
 * @throws {SearchBinaryMissingError} When the gzip data is invalid, the decompressed tar exceeds 64 MiB, a tar header or size is malformed, the entry is truncated, or the exact entry is absent.
 * @function extractRipgrepFromTarGz
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { readFile } from "node:fs/promises";
 * import {
 *   extractRipgrepFromTarGz,
 * } from "@decaf-ts/integrations/fs/search";
 *
 * const archive = await readFile("ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz");
 * const entry = "ripgrep-15.2.0-x86_64-unknown-linux-musl/rg";
 * const binary = extractRipgrepFromTarGz(archive, entry);
 * ```
 */
export function extractRipgrepFromTarGz(
  archive: Buffer,
  binaryPath: string
): Buffer {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, {
      maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
    });
  } catch (error) {
    throw new SearchBinaryMissingError(
      `refusing ripgrep archive: invalid gzip data (${error instanceof Error ? error.message : String(error)})`
    );
  }

  const expected = binaryPath.replace(/^\.?\//, "").replace(/\\/g, "/");
  let offset = 0;
  while (offset + TAR_BLOCK_BYTES <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) break;

    if (!isValidTarChecksum(header)) {
      throw new SearchBinaryMissingError(
        "refusing ripgrep archive: malformed tar entry header checksum"
      );
    }

    const name = cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    const sizeRaw = cString(header.subarray(124, 136)).trim();
    const typeFlag = header[156];
    let size = 0;
    if (sizeRaw.length > 0) {
      if (!/^[0-7]+$/.test(sizeRaw)) {
        throw new SearchBinaryMissingError(
          "refusing ripgrep archive: malformed tar entry size"
        );
      }
      size = parseInt(sizeRaw, 8);
    }
    if (!Number.isFinite(size) || size < 0) {
      throw new SearchBinaryMissingError(
        "refusing ripgrep archive: malformed tar entry size"
      );
    }

    const entryPath = `${prefix ? `${prefix}/` : ""}${name}`
      .replace(/^\.?\//, "")
      .replace(/\\/g, "/");
    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    const isRegularFile = typeFlag === 0 || typeFlag === 48;
    if (isRegularFile && entryPath === expected) {
      if (dataEnd > tar.length) {
        throw new SearchBinaryMissingError(
          "refusing ripgrep archive: truncated tar entry"
        );
      }
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }

    offset = dataStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }

  throw new SearchBinaryMissingError(
    `refusing ripgrep archive: entry "${expected}" was not found`
  );
}

function isValidTarChecksum(header: Buffer): boolean {
  const storedRaw = cString(header.subarray(148, 156)).trim();
  if (!/^[0-7]+$/.test(storedRaw)) return false;
  const stored = parseInt(storedRaw, 8);
  let unsigned = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    unsigned += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return stored === unsigned;
}

function cString(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return (end === -1 ? bytes : bytes.subarray(0, end)).toString("utf8");
}

function validateDownloadUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`invalid ripgrep download URL "${raw}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `unsupported ripgrep download protocol "${parsed.protocol}" (https required)`
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) {
    throw new Error(`refusing ripgrep download from untrusted host "${parsed.hostname}"`);
  }
  return parsed;
}

function fetchArchive(
  url: string,
  timeoutMs: number,
  redirects = 0,
  deadline = Date.now() + timeoutMs
): Promise<Buffer> {
  return new Promise((resolveArchive, rejectArchive) => {
    let parsed: URL;
    try {
      parsed = validateDownloadUrl(url);
    } catch (error) {
      rejectArchive(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      rejectArchive(new Error(`ripgrep download timed out after ${timeoutMs}ms`));
      return;
    }

    let settled = false;
    let redirected = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const succeed = (data: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveArchive(data);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectArchive(error instanceof Error ? error : new Error(String(error)));
    };

    const get = parsed.protocol === "https:" ? httpsGet : httpGet;
    const request = get(parsed, { timeout: remaining }, (response) => {
      if (settled || redirected) {
        response.resume();
        return;
      }
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirects >= MAX_REDIRECTS) {
          fail(new Error("too many redirects while downloading ripgrep"));
          return;
        }
        let next: string;
        try {
          next = new URL(response.headers.location, parsed).toString();
          validateDownloadUrl(next);
        } catch (error) {
          fail(
            error instanceof Error
              ? error
              : new Error(`invalid redirect location while downloading ripgrep`)
          );
          return;
        }
        redirected = true;
        cleanup();
        fetchArchive(next, timeoutMs, redirects + 1, deadline).then(
          succeed,
          fail
        );
        return;
      }
      if (status !== 200) {
        response.resume();
        fail(new Error(`ripgrep download failed with HTTP ${status}`));
        return;
      }
      const chunks: Buffer[] = [];
      let received = 0;
      response.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buffer.length;
        if (received > MAX_ARCHIVE_BYTES) {
          response.destroy();
          request.destroy();
          fail(
            new Error(
              `ripgrep download exceeded maximum size of ${MAX_ARCHIVE_BYTES} bytes`
            )
          );
          return;
        }
        chunks.push(buffer);
      });
      response.on("end", () => succeed(Buffer.concat(chunks)));
      response.on("error", fail);
    });
    timer = setTimeout(() => {
      request.destroy();
      fail(new Error(`ripgrep download timed out after ${timeoutMs}ms`));
    }, remaining);
    request.on("timeout", () => {
      request.destroy();
      fail(new Error(`ripgrep download timed out after ${timeoutMs}ms`));
    });
    request.on("error", fail);
  });
}

function writeCachedBinary(target: string, binary: Buffer): void {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  const temporary = join(
    directory,
    `.${basename(target)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`
  );
  try {
    writeFileSync(temporary, binary, { mode: 0o755 });
    chmodSync(temporary, 0o755);
    renameSync(temporary, target);
    chmodSync(target, 0o755);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * @description Ensures a verified ripgrep binary is available, downloading and caching it on demand.
 * @summary First resolves an existing binary through
 * {@link resolveRipgrepBinary}. When none is found it fails closed for a
 * configured override (never downloading over a missing override) and for
 * targets without a registered release in {@link RIPGREP_RELEASES}. Downloads
 * run unless `options.download === false` or `DECAF_RIPGREP_DOWNLOAD=0`.
 * The archive is fetched over HTTPS from an allowlisted GitHub host with at
 * most 5 redirects, a 60s default total deadline, and a 32 MiB response cap,
 * then verified against the pinned archive SHA-256, extracted with
 * {@link extractRipgrepFromTarGz}, verified against the pinned executable
 * SHA-256, and written atomically into {@link ripgrepCachePath} with executable
 * permissions. A custom `readArchive` callback bypasses the network fetch but
 * still undergoes checksum and archive validation. Every download, URL,
 * redirect, size, tar, or checksum failure throws
 * {@link SearchBinaryMissingError}.
 * @param {RipgrepEnsureOptions} [options={}] Resolution, download, timeout, and archive-reader overrides.
 * @returns {Promise<string>} Absolute path to the verified executable (existing or newly cached).
 * @throws {SearchBinaryMissingError} When no verified binary can be resolved or fetched.
 * @function ensureRipgrepBinary
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { ensureRipgrepBinary } from "@decaf-ts/integrations/fs/search";
 *
 * const binary = await ensureRipgrepBinary({ cwd: process.cwd() });
 * // path to the verified ripgrep executable (cached when downloaded)
 * ```
 *
 * @mermaid
 * sequenceDiagram
 *   autonumber
 *   participant Caller
 *   participant Ensure as ensureRipgrepBinary
 *   participant Resolve as resolveRipgrepBinary
 *   participant Cache as Cache
 *   participant GitHub as GitHub release
 *   Caller->>Ensure: ensureRipgrepBinary(options)
 *   activate Ensure
 *   Ensure->>Resolve: resolveRipgrepBinary(options)
 *   alt verified binary found
 *     Resolve-->>Ensure: existing executable path
 *     Ensure-->>Caller: existing executable path
 *   else SearchBinaryMissingError
 *     Resolve-->>Ensure: SearchBinaryMissingError
 *     Ensure->>Ensure: check override, release, and download flag
 *     Ensure->>GitHub: HTTPS GET pinned archive
 *     GitHub-->>Ensure: archive bytes
 *     Ensure->>Ensure: verify archive SHA-256 and extract executable
 *     Ensure->>Cache: verify executable SHA-256 and write atomically
 *     Cache-->>Ensure: cached executable path
 *     Ensure-->>Caller: cached executable path
 *   end
 *   deactivate Ensure
 */
export async function ensureRipgrepBinary(
  options: RipgrepEnsureOptions = {}
): Promise<string> {
  let missing: unknown;
  try {
    return resolveRipgrepBinary(options);
  } catch (error) {
    if (!(error instanceof SearchBinaryMissingError)) throw error;
    missing = error;
  }

  const env = options.env ?? process.env;
  const override = configuredBinaryOverride(options);
  if (override !== undefined) {
    throw missing;
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const directory = ripgrepPlatformKey(platform, arch);
  const release = RIPGREP_RELEASES[directory];
  if (!release || release.platform !== platform) {
    throw new SearchBinaryMissingError(
      `no verified ripgrep ${RIPGREP_VERSION} release is registered for "${directory}" (${ripgrepExecutableName(platform)})`
    );
  }
  if (options.download === false || env.DECAF_RIPGREP_DOWNLOAD === "0") {
    throw missing;
  }

  const readArchive =
    options.readArchive ??
    ((url: string) =>
      fetchArchive(url, options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS));
  let archive: Buffer;
  try {
    archive = await readArchive(release.archiveUrl);
  } catch (error) {
    throw new SearchBinaryMissingError(
      `failed to download verified ripgrep ${RIPGREP_VERSION} from ${release.archiveUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  verifyChecksum(archive, release.archiveSha256, "ripgrep release archive");
  const binary = extractRipgrepFromTarGz(archive, release.archiveBinaryPath);
  verifyChecksum(binary, release.binarySha256, "ripgrep executable");

  const target = ripgrepCachePath(options);
  writeCachedBinary(target, binary);
  return target;
}
