import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { PluginError } from "@decaf-ts/ui-decorators/plugin";

/**
 * @description Schema identifier required in `template.json`.
 * @constant
 * @type {string}
 * @memberOf module:create-decaf-plugin
 */
export const TEMPLATE_SCHEMA = "decaf.plugin.template.v2";

/**
 * @description Schema identifier written into `.decaf-scaffold.json`.
 * @constant
 * @type {string}
 * @memberOf module:create-decaf-plugin
 */
export const SCAFFOLD_SCHEMA = "decaf.scaffold.v1";

/**
 * @description Environment variable that overrides the template cache root.
 * @constant
 * @type {string}
 * @memberOf module:create-decaf-plugin
 */
export const TEMPLATE_CACHE_ENV = "DECAF_PLUGIN_TEMPLATE_CACHE";

/**
 * @description Default template source descriptor.
 * @summary Points at the public `decaf-ts/decaf-plugin-templates` repository,
 * the `plugin/v2` template path, and the `v2.0.0` ref.
 * @interface DefaultTemplateSource
 * @memberOf module:create-decaf-plugin
 */
export interface DefaultTemplateSource {
  /** Source kind; always `github` for the default. */
  kind: "github";
  /** `owner/repo` of the template repository. */
  repo: string;
  /** Subdirectory inside the repository that holds the template. */
  path: string;
  /** Tag or commit ref. */
  ref: string;
}

/**
 * @description Default template source used when none is configured.
 * @constant
 * @type {DefaultTemplateSource}
 * @memberOf module:create-decaf-plugin
 */
export const DEFAULT_TEMPLATE_SOURCE: DefaultTemplateSource = {
  kind: "github",
  repo: "decaf-ts/decaf-plugin-templates",
  path: "plugin/v2",
  ref: "v2.0.0",
};

/**
 * @description Declaration of one template variable in `template.json`.
 * @interface TemplateVariableSpec
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateVariableSpec {
  /** Reject rendering when the variable has no value. */
  required?: boolean;
  /** Value used when the caller does not supply one. */
  default?: string;
  /** Human-readable description of the variable. */
  description?: string;
}

/**
 * @description Parsed `template.json` manifest.
 * @summary Describes the template schema, the plugin API version and dependency
 * ranges it targets, the variables it accepts, and the file map to render.
 * @interface TemplateManifest
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateManifest {
  /** Template schema identifier; must equal {@link TEMPLATE_SCHEMA}. */
  schema: string;
  /** Plugin API version the generated package targets. */
  pluginApiVersion: number;
  /** Supported `@decaf-ts/integrations` version range. */
  sdkRange: string;
  /** Optional `@decaf-ts/integrations` range for generated manifests. */
  integrationsRange?: string;
  /** Optional `@decaf-ts/ui-decorators` range for generated manifests. */
  uiDecoratorsRange?: string;
  /** Declared template variables. */
  variables: Record<string, TemplateVariableSpec>;
  /** Destination template path to source file path. */
  files: Record<string, string>;
}

/**
 * @description Integrity metadata for a resolved template tree.
 * @summary `digest` is the SHA-256 of the tree computed by
 * {@link computeTemplateDigest}; `verified` is `true` only when it matched an
 * expected digest.
 * @interface TemplateIntegrity
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateIntegrity {
  /** Digest algorithm; always `sha256`. */
  algorithm: "sha256";
  /** Hex-encoded SHA-256 digest of the template tree. */
  digest: string;
  /** Whether the digest matched an expected value. */
  verified: boolean;
}

/**
 * @description Outcome of resolving a template source.
 * @summary Reports where the template came from, whether it was a fallback,
 * and its verified integrity. `reason` explains a fallback when one occurred.
 * @interface TemplateResolution
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateResolution {
  /** Absolute path to the resolved template root. */
  root: string;
  /** `owner/repo`, or `local` for local sources. */
  repo: string;
  /** Template subdirectory inside the repository. */
  path: string;
  /** Tag or commit ref. */
  ref: string;
  /** Where the template was sourced from. */
  origin: "network" | "cache" | "embedded" | "local" | "local-tarball";
  /** Whether an embedded fallback was used. */
  fallback: boolean;
  /** Integrity metadata for the resolved tree. */
  integrity: TemplateIntegrity;
  /** Why a fallback occurred, when applicable. */
  reason?: string;
}

/**
 * @description Per-call overrides for template source resolution.
 * @interface TemplateSourceOptions
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateSourceOptions {
  /** Override the ref for this call. */
  ref?: string;
  /** Force cache/embedded resolution without network access. */
  offline?: boolean;
}

/**
 * @description Resolvable template source.
 * @summary `fetch` returns the resolved root path, while `resolve` returns the
 * full {@link TemplateResolution}. `last` exposes the most recent resolution.
 * @interface TemplateSource
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateSource {
  /** Tag or commit ref the source targets. */
  readonly ref: string;
  /** `owner/repo`, or `local`. */
  readonly repo: string;
  /** Template subdirectory inside the repository. */
  readonly path: string;
  /** Resolves the template and returns its root path. */
  fetch(options?: TemplateSourceOptions): Promise<string>;
  /** Resolves the template and returns its full resolution. */
  resolve(options?: TemplateSourceOptions): Promise<TemplateResolution>;
  /** Most recent resolution, when one has run. */
  readonly last?: TemplateResolution;
}

/**
 * @description Options for {@link createTemplateSource}.
 * @summary Selects the source kind from `source`: `github:owner/repo#ref`
 * yields a {@link GithubTemplateSource}, an existing directory yields a
 * {@link LocalTemplateSource}, and an existing file (`.tar.gz`) yields a
 * {@link LocalTarballTemplateSource}. With no `source`, the default GitHub
 * source is used.
 * @interface TemplateSourceSelection
 * @extends TemplateSourceOptions
 * @memberOf module:create-decaf-plugin
 */
export interface TemplateSourceSelection extends TemplateSourceOptions {
  /** Source selector: GitHub reference, directory, or tarball path. */
  source?: string;
  /** Template cache root. */
  cacheRoot?: string;
  /** Subdirectory inside a GitHub template repository. */
  templatePath?: string;
  /** Embedded fallback template root. */
  embeddedRoot?: string;
  /** Expected SHA-256 digest for the resolved tree. */
  integrity?: string;
  /** Custom `fetch` implementation. */
  fetchImpl?: typeof fetch;
  /** Network timeout in milliseconds. */
  timeoutMs?: number;
  /** Downloaded-archive cap; defaults to {@link MAX_TEMPLATE_DOWNLOAD_BYTES}. */
  maxDownloadBytes?: number;
  /** Decompressed-archive cap; defaults to {@link MAX_TEMPLATE_UNCOMPRESSED_BYTES}. */
  maxUncompressedBytes?: number;
}

const TAR_BLOCK = 512;

/**
 * @description Default cap for a downloaded template archive.
 * @summary Bounds the compressed bytes read from a remote template source so a
 * hostile or broken endpoint cannot exhaust memory before decompression runs.
 * Override it per source with `maxDownloadBytes`.
 * @constant
 * @type {number}
 * @memberOf module:create-decaf-plugin
 */
export const MAX_TEMPLATE_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/**
 * @description Default cap for the decompressed template archive.
 * @summary Bounds the tar stream produced by `gunzipSync`, stopping a gzip bomb
 * regardless of the compressed download size. Override it per source with
 * `maxUncompressedBytes`.
 * @constant
 * @type {number}
 * @memberOf module:create-decaf-plugin
 */
export const MAX_TEMPLATE_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

/**
 * @description Computes the hex SHA-256 of a string or byte buffer.
 * @param {string | Uint8Array} value Content to hash.
 * @returns {string} Hex-encoded digest.
 * @function sha256Hex
 * @memberOf module:create-decaf-plugin
 */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  walk(root);
  return files;
}

const DIGEST_EXCLUDED = new Set(["integrity.json", ".decaf-template.json"]);

/**
 * @description Computes a deterministic SHA-256 digest of a template tree.
 * @summary Hashes every file's POSIX-relative path and bytes in sorted order,
 * excluding the generated `integrity.json` and `.decaf-template.json` records so
 * the digest can be written beside the files it describes.
 * @param {string} root Template root directory.
 * @returns {string} Hex-encoded tree digest.
 * @function computeTemplateDigest
 * @memberOf module:create-decaf-plugin
 */
export function computeTemplateDigest(root: string): string {
  const files = listFiles(root)
    .map((file) => ({ file, key: toPosix(relative(root, file)) }))
    .filter((entry) => !DIGEST_EXCLUDED.has(entry.key))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const hash = createHash("sha256");
  for (const { file, key } of files) {
    hash.update(key);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * @description Reads and validates a template's `template.json`.
 * @summary Enforces the {@link TEMPLATE_SCHEMA} identifier, an integer
 * `pluginApiVersion`, a non-empty `sdkRange`, and object `variables` / `files`
 * maps.
 * @param {string} root Template root directory.
 * @returns {TemplateManifest} The parsed, validated manifest.
 * @throws {PluginError} When the file is missing, invalid JSON, or fails a
 * schema check.
 * @function readTemplateManifest
 * @memberOf module:create-decaf-plugin
 */
export function readTemplateManifest(root: string): TemplateManifest {
  const path = join(root, "template.json");
  if (!existsSync(path)) {
    throw new PluginError(`Template root "${root}" has no template.json`);
  }
  let manifest: TemplateManifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as TemplateManifest;
  } catch (error: unknown) {
    throw new PluginError(
      `Template manifest "${path}" is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (manifest.schema !== TEMPLATE_SCHEMA) {
    throw new PluginError(
      `Unsupported template schema "${manifest.schema}"; expected "${TEMPLATE_SCHEMA}"`
    );
  }
  if (!Number.isInteger(manifest.pluginApiVersion)) {
    throw new PluginError("template.json requires an integer pluginApiVersion");
  }
  if (typeof manifest.sdkRange !== "string" || !manifest.sdkRange.length) {
    throw new PluginError("template.json requires an sdkRange");
  }
  if (!manifest.variables || typeof manifest.variables !== "object") {
    throw new PluginError("template.json requires a variables object");
  }
  if (!manifest.files || typeof manifest.files !== "object") {
    throw new PluginError("template.json requires a files object");
  }
  return manifest;
}

/**
 * @description Normalizes a value into a safe template-cache path segment.
 * @summary Replaces disallowed characters with underscores, then rejects an
 * empty result, `.`, `..`, or a leading dot so a repository or ref value cannot
 * escape the cache root.
 * @param {string} value Raw repository, ref, or path segment.
 * @returns {string} The sanitized cache segment.
 * @throws {PluginError} When the sanitized segment is empty, `.`, `..`, or
 * starts with a dot.
 * @function cacheSegment
 */
function cacheSegment(value: string): string {
  const segment = value.replace(/[^a-zA-Z0-9._-]+/g, "_");
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.startsWith(".")
  ) {
    throw new PluginError(
      `Invalid template cache segment "${value}"; segments must be non-empty ` +
        `and may not be "." or ".." or start with a dot`
    );
  }
  return segment;
}

function defaultCacheRoot(explicit?: string): string {
  return (
    explicit ??
    process.env[TEMPLATE_CACHE_ENV] ??
    join(homedir(), ".cache", "decaf", "plugin-templates")
  );
}

/**
 * @description Locates the embedded template shipped with the package.
 * @summary Tries an explicit path, then `DECAF_PLUGIN_TEMPLATE_ROOT`, then
 * well-known `templates/plugin/v2` locations while walking up from the current
 * working directory.
 * @param {string} [explicit] Explicit template root to try first.
 * @returns {string} Absolute path to a directory containing `template.json`.
 * @throws {PluginError} When no embedded template is found.
 * @function resolveEmbeddedTemplateRoot
 * @memberOf module:create-decaf-plugin
 */
export function resolveEmbeddedTemplateRoot(explicit?: string): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(resolve(explicit));
  if (process.env.DECAF_PLUGIN_TEMPLATE_ROOT) {
    candidates.push(resolve(process.env.DECAF_PLUGIN_TEMPLATE_ROOT));
  }
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(join(directory, "templates", "plugin", "v2"));
    candidates.push(join(directory, "integrations", "templates", "plugin", "v2"));
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "template.json"))) return candidate;
  }
  throw new PluginError(
    "Embedded plugin template not found; pass a template source or set DECAF_PLUGIN_TEMPLATE_ROOT"
  );
}

function readIntegrityManifest(root: string): Record<string, string> {
  const path = join(root, "integrity.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      templates?: Record<string, string>;
    };
    return parsed.templates ?? {};
  } catch {
    return {};
  }
}

function verifyIntegrity(
  root: string,
  expected: string | undefined,
  component: string
): TemplateIntegrity {
  const digest = computeTemplateDigest(root);
  if (expected) {
    if (digest !== expected) {
      throw new PluginError(
        `Template integrity check failed for ${component}: expected ${expected}, got ${digest}`
      );
    }
    return { algorithm: "sha256", digest, verified: true };
  }
  return { algorithm: "sha256", digest, verified: false };
}

function assertTemplateRoot(root: string, component: string): void {
  if (!existsSync(join(root, "template.json"))) {
    throw new PluginError(
      `Resolved template ${component} does not contain template.json (root: ${root})`
    );
  }
}

function readOctal(buffer: Uint8Array, offset: number, length: number): number {
  const text = Buffer.from(buffer.subarray(offset, offset + length))
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  return text ? parseInt(text, 8) : 0;
}

function readString(buffer: Uint8Array, offset: number, length: number): string {
  return Buffer.from(buffer.subarray(offset, offset + length))
    .toString("utf8")
    .replace(/\0.*$/, "");
}

function parsePax(buffer: Uint8Array): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  const text = Buffer.from(buffer).toString("utf8");
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const length = parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return result;
}

interface TarEntryHeader {
  name: string;
  type: string;
  linkname: string;
  size: number;
  dataStart: number;
}

function readTarEntries(buffer: Uint8Array): TarEntryHeader[] {
  const entries: TarEntryHeader[] = [];
  let offset = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  while (offset + TAR_BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + TAR_BLOCK);
    if (header.every((value) => value === 0)) break;
    const name = readString(header, 0, 100);
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0) || "0";
    const linkname = readString(header, 157, 100);
    const prefix = readString(header, 345, 155);
    const dataStart = offset + TAR_BLOCK;
    const data = buffer.subarray(dataStart, dataStart + size);
    const next = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (type === "x" || type === "X") {
      pax = parsePax(data);
    } else if (type === "g") {
      globalPax = { ...globalPax, ...parsePax(data) };
    } else if (type === "L") {
      longName = readString(data, 0, data.length);
    } else if (type === "K") {
      longLink = readString(data, 0, data.length);
    } else {
      const path = pax.path ?? globalPax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
      entries.push({
        name: path,
        type,
        linkname: pax.linkpath ?? longLink ?? linkname,
        size,
        dataStart,
      });
      longName = undefined;
      longLink = undefined;
      pax = {};
    }
    offset = next;
  }
  return entries;
}

function safeRelativePath(name: string): string | undefined {
  const normalized = name.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized === "." || isAbsolute(normalized)) return undefined;
  const parts = normalized.split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "..")) return undefined;
  return parts.join("/");
}

/**
 * @description Detects the Node buffer-size error raised by `gunzipSync`.
 * @summary Matches the `ERR_BUFFER_TOO_LARGE` code or a "larger than" message so
 * an exceeded decompression cap is reported as a template error.
 * @param {unknown} error Thrown decompression error.
 * @returns {boolean} `true` when the error represents an exceeded output cap.
 * @function isBufferTooLarge
 */
function isBufferTooLarge(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: string; message?: string };
  return (
    candidate.code === "ERR_BUFFER_TOO_LARGE" ||
    /larger than/i.test(candidate.message ?? "")
  );
}

/**
 * @description Reads a fetch response body while enforcing a byte cap.
 * @summary Streams the body when the runtime exposes a reader, so an oversized
 * response stops before it is fully buffered. Falls back to `arrayBuffer()`
 * for responses without a stream (for example the injected fetch used by
 * tests), still rejecting a body larger than `maxBytes`.
 * @param {Response} response Fetch response.
 * @param {number} maxBytes Maximum accepted body size in bytes.
 * @returns {Promise<Uint8Array>} The response body.
 * @throws {PluginError} When the declared or actual body exceeds `maxBytes`.
 * @function readResponseCapped
 * @memberOf module:create-decaf-plugin
 */
async function readResponseCapped(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declared = Number(
    response.headers?.get?.("content-length") ?? Number.NaN
  );
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PluginError(
      `Template download exceeds the ${maxBytes}-byte limit (content-length ${declared})`
    );
  }
  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PluginError(
          `Template download exceeds the ${maxBytes}-byte limit`
        );
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new PluginError(
      `Template download exceeds the ${maxBytes}-byte limit`
    );
  }
  return bytes;
}

/**
 * @description Extracts a `.tar.gz` buffer into a destination directory.
 * @summary A small, dependency-free tar reader that understands ustar names,
 * PAX extended headers, GNU long names/links, and directory/file/symlink
 * entries. When every entry shares one top-level directory, that directory is
 * stripped. Absolute paths and `..` segments are ignored, and symlinks are only
 * created when they stay inside the destination.
 * @param {Uint8Array} buffer Gzipped tarball bytes.
 * @param {string} destination Directory to extract into (created if missing).
 * @param {number} [maxUncompressedBytes] Decompressed-size cap; defaults to
 * {@link MAX_TEMPLATE_UNCOMPRESSED_BYTES}.
 * @returns {void}
 * @throws {PluginError} When the decompressed archive exceeds the cap.
 * @function extractTarGz
 * @memberOf module:create-decaf-plugin
 */
export function extractTarGz(
  buffer: Uint8Array,
  destination: string,
  maxUncompressedBytes: number = MAX_TEMPLATE_UNCOMPRESSED_BYTES
): void {
  let tar: Buffer;
  try {
    tar = gunzipSync(buffer, { maxOutputLength: maxUncompressedBytes });
  } catch (error: unknown) {
    if (isBufferTooLarge(error)) {
      throw new PluginError(
        `Template archive exceeds the ${maxUncompressedBytes}-byte uncompressed limit`
      );
    }
    throw error;
  }
  const entries = readTarEntries(tar);
  const names = entries.map((entry) => entry.name).filter(Boolean);
  const tops = new Set(names.map((name) => name.split("/")[0]));
  const stripRoot =
    tops.size === 1 &&
    names.every((name) => name === [...tops][0] || name.startsWith(`${[...tops][0]}/`));
  const top = stripRoot ? [...tops][0] : undefined;
  mkdirSync(destination, { recursive: true });
  for (const entry of entries) {
    let name = safeRelativePath(entry.name);
    if (!name) continue;
    if (top && (name === top || name.startsWith(`${top}/`))) {
      name = name.slice(top.length + 1);
    }
    if (!name) continue;
    const target = join(destination, name);
    if (entry.type === "5") {
      mkdirSync(target, { recursive: true });
    } else if (entry.type === "0" || entry.type === "\0" || entry.type === "7") {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, tar.subarray(entry.dataStart, entry.dataStart + entry.size));
    } else if (entry.type === "2") {
      const link = entry.linkname;
      if (!link || isAbsolute(link)) continue;
      const resolved = resolve(dirname(target), link);
      if (!resolved.startsWith(`${resolve(destination)}${sep}`) && resolved !== resolve(destination)) {
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      try {
        symlinkSync(link, target);
      } catch {
        // ignore duplicate or unsupported symlink entries
      }
    }
  }
}

abstract class BaseTemplateSource implements TemplateSource {
  abstract readonly repo: string;
  abstract readonly path: string;
  abstract readonly ref: string;
  last?: TemplateResolution;

  abstract resolve(options?: TemplateSourceOptions): Promise<TemplateResolution>;

  async fetch(options: TemplateSourceOptions = {}): Promise<string> {
    return (await this.resolve(options)).root;
  }

  protected remember(resolution: TemplateResolution): TemplateResolution {
    this.last = resolution;
    return resolution;
  }
}

/**
 * @description Configuration for a {@link LocalTemplateSource}.
 * @interface LocalTemplateSourceConfig
 * @memberOf module:create-decaf-plugin
 */
export interface LocalTemplateSourceConfig {
  /** Directory containing the template. */
  root: string;
  /** Ref label reported in resolutions; defaults to `local:<basename>`. */
  ref?: string;
  /** Expected SHA-256 digest for the template tree. */
  integrity?: string;
}

/**
 * @description Template source backed by a local directory.
 * @summary Resolves in place with `origin: "local"`, optionally verifying an
 * expected integrity digest. The constructor requires the directory to contain
 * `template.json`.
 * @class LocalTemplateSource
 * @extends BaseTemplateSource
 * @memberOf module:create-decaf-plugin
 */
export class LocalTemplateSource extends BaseTemplateSource {
  /** Always `local` for a local directory source. */
  readonly repo = "local";
  /** Local sources have no repository subdirectory. */
  readonly path = "";
  /** Ref label reported in resolutions. */
  readonly ref: string;
  private readonly root: string;
  private readonly expected?: string;

  /**
   * @description Creates a local directory template source.
   * @param {LocalTemplateSourceConfig} config Source configuration.
   * @throws {PluginError} When the directory lacks `template.json`.
   */
  constructor(config: LocalTemplateSourceConfig) {
    super();
    this.root = resolve(config.root);
    this.ref = config.ref ?? `local:${basename(this.root)}`;
    this.expected = config.integrity;
    assertTemplateRoot(this.root, this.ref);
  }

  /**
   * @description Resolves the local directory and optionally verifies integrity.
   * @param {TemplateSourceOptions} [options] Per-call overrides.
   * @returns {Promise<TemplateResolution>} The local resolution.
   */
  async resolve(options: TemplateSourceOptions = {}): Promise<TemplateResolution> {
    const integrity = verifyIntegrity(
      this.root,
      this.expected,
      `local template ${this.ref}`
    );
    return this.remember({
      root: this.root,
      repo: this.repo,
      path: this.path,
      ref: options.ref ?? this.ref,
      origin: "local",
      fallback: false,
      integrity,
    });
  }
}

/**
 * @description Configuration for a {@link LocalTarballTemplateSource}.
 * @interface LocalTarballTemplateSourceConfig
 * @memberOf module:create-decaf-plugin
 */
export interface LocalTarballTemplateSourceConfig {
  /** Path to the `.tar.gz` template archive. */
  tarball: string;
  /** Template cache root; defaults to the user cache directory. */
  cacheRoot?: string;
  /** Ref label; defaults to a short SHA-256 of the tarball bytes. */
  ref?: string;
  /** Expected SHA-256 digest for the extracted tree. */
  integrity?: string;
  /** Decompressed-size cap; defaults to {@link MAX_TEMPLATE_UNCOMPRESSED_BYTES}. */
  maxUncompressedBytes?: number;
}

/**
 * @description Template source backed by a local `.tar.gz` archive.
 * @summary Extracts the archive into the cache on first resolve and reuses the
 * cached tree afterwards. With `offline`, an uncached ref throws instead of
 * extracting.
 * @class LocalTarballTemplateSource
 * @extends BaseTemplateSource
 * @memberOf module:create-decaf-plugin
 */
export class LocalTarballTemplateSource extends BaseTemplateSource {
  /** Always `local` for a local tarball source. */
  readonly repo = "local";
  /** Local sources have no repository subdirectory. */
  readonly path = "";
  /** Ref label reported in resolutions. */
  readonly ref: string;
  private readonly tarball: string;
  private readonly cacheRoot: string;
  private readonly expected?: string;
  private readonly maxUncompressedBytes: number;

  /**
   * @description Creates a local tarball template source.
   * @param {LocalTarballTemplateSourceConfig} config Source configuration.
   */
  constructor(config: LocalTarballTemplateSourceConfig) {
    super();
    this.tarball = resolve(config.tarball);
    this.cacheRoot = defaultCacheRoot(config.cacheRoot);
    mkdirSync(this.cacheRoot, { recursive: true });
    const bytes = readFileSync(this.tarball);
    this.ref = config.ref ?? `sha256:${sha256Hex(bytes).slice(0, 16)}`;
    this.expected = config.integrity;
    this.maxUncompressedBytes =
      config.maxUncompressedBytes ?? MAX_TEMPLATE_UNCOMPRESSED_BYTES;
  }

  /**
   * @description Extracts (or reuses) the cached tarball tree.
   * @param {TemplateSourceOptions} [options] Per-call overrides.
   * @returns {Promise<TemplateResolution>} The local-tarball resolution.
   * @throws {PluginError} When offline and the ref is not cached, or extraction
   * fails.
   */
  async resolve(options: TemplateSourceOptions = {}): Promise<TemplateResolution> {
    const ref = options.ref ?? this.ref;
    mkdirSync(this.cacheRoot, { recursive: true });
    const cacheDir = join(this.cacheRoot, "local", cacheSegment(ref));
    if (!existsSync(join(cacheDir, "template.json"))) {
      if (options.offline) {
        throw new PluginError(
          `Offline template "${ref}" is not cached at ${cacheDir}`
        );
      }
      const temp = mkdtempSync(join(this.cacheRoot, ".tmp-"));
      try {
        extractTarGz(
          readFileSync(this.tarball),
          temp,
          this.maxUncompressedBytes
        );
        rmSync(cacheDir, { recursive: true, force: true });
        mkdirSync(dirname(cacheDir), { recursive: true });
        renameSync(temp, cacheDir);
      } catch (error: unknown) {
        rmSync(temp, { recursive: true, force: true });
        throw new PluginError(
          `Failed to extract template tarball "${this.tarball}" (ref ${ref}): ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
    const integrity = verifyIntegrity(
      cacheDir,
      this.expected,
      `local tarball template ${ref}`
    );
    return this.remember({
      root: cacheDir,
      repo: this.repo,
      path: this.path,
      ref,
      origin: "local-tarball",
      fallback: false,
      integrity,
    });
  }
}

/**
 * @description Validates a GitHub `owner/repo` selector before it is used in a
 * download URL or cache path.
 * @summary Both segments must be non-empty, must not be `.`, `..`, or start
 * with a dot, and may contain only letters, digits, `.`, `_`, and `-`.
 * @param {string} repo Candidate repository selector.
 * @returns {void}
 * @throws {PluginError} When `repo` is not a safe `owner/repo` pair.
 * @function assertGithubRepo
 */
function assertGithubRepo(repo: string): void {
  const segments = repo?.split("/") ?? [];
  if (
    segments.length !== 2 ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.startsWith(".") ||
        /[^a-zA-Z0-9._-]/.test(segment)
    )
  ) {
    throw new PluginError(
      `GitHub template repo must be "owner/repo" with safe segments; got "${repo}"`
    );
  }
}

/**
 * @description Configuration for a {@link GithubTemplateSource}.
 * @interface GithubTemplateSourceConfig
 * @memberOf module:create-decaf-plugin
 */
export interface GithubTemplateSourceConfig {
  /** `owner/repo` of the template repository. */
  repo: string;
  /** Template subdirectory inside the repository. */
  path: string;
  /** Tag or commit ref; defaults to {@link DEFAULT_TEMPLATE_SOURCE}. */
  ref?: string;
  /** Template cache root; defaults to the user cache directory. */
  cacheRoot?: string;
  /** Expected SHA-256 digest for the template tree. */
  integrity?: string;
  /** Custom `fetch` implementation. */
  fetchImpl?: typeof fetch;
  /** Network timeout in milliseconds; defaults to 30 seconds. */
  timeoutMs?: number;
  /** Embedded fallback template root. */
  embeddedRoot?: string;
  /** Downloaded-archive cap; defaults to {@link MAX_TEMPLATE_DOWNLOAD_BYTES}. */
  maxDownloadBytes?: number;
  /** Decompressed-archive cap; defaults to {@link MAX_TEMPLATE_UNCOMPRESSED_BYTES}. */
  maxUncompressedBytes?: number;
}

/**
 * @description Template source backed by a GitHub repository tarball.
 * @summary Resolves from the cache, then the network, then (for the default
 * request) the embedded template. Integrity is verified when an expected digest
 * is known, and network failures fall back to the cache or embedded copy when
 * possible. The embedded `integrity.json` manifest is trusted only when the
 * resolved root equals the explicit `embeddedRoot` anchor; an unanchored
 * fallback reports `verified: false`. A non-default ref must be covered by the
 * pinned integrity manifest or supplied with an explicit digest, otherwise
 * resolution fails before the download.
 * @class GithubTemplateSource
 * @extends BaseTemplateSource
 * @memberOf module:create-decaf-plugin
 */
export class GithubTemplateSource extends BaseTemplateSource {
  /** `owner/repo` of the template repository. */
  readonly repo: string;
  /** Template subdirectory inside the repository. */
  readonly path: string;
  /** Tag or commit ref. */
  readonly ref: string;
  private readonly cacheRoot: string;
  private readonly expected?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly embeddedRoot?: string;
  private readonly maxDownloadBytes: number;
  private readonly maxUncompressedBytes: number;

  /**
   * @description Creates a GitHub template source.
   * @param {GithubTemplateSourceConfig} config Source configuration.
   * @throws {PluginError} When `repo` is not a safe `owner/repo` pair.
   */
  constructor(config: GithubTemplateSourceConfig) {
    super();
    assertGithubRepo(config.repo);
    this.repo = config.repo;
    this.path = config.path;
    this.ref = config.ref ?? DEFAULT_TEMPLATE_SOURCE.ref;
    this.cacheRoot = defaultCacheRoot(config.cacheRoot);
    mkdirSync(this.cacheRoot, { recursive: true });
    this.expected = config.integrity;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.embeddedRoot = config.embeddedRoot;
    this.maxDownloadBytes =
      config.maxDownloadBytes ?? MAX_TEMPLATE_DOWNLOAD_BYTES;
    this.maxUncompressedBytes =
      config.maxUncompressedBytes ?? MAX_TEMPLATE_UNCOMPRESSED_BYTES;
  }

  private cacheDir(ref: string): string {
    return join(
      this.cacheRoot,
      ...this.repo.split("/").filter(Boolean).map(cacheSegment),
      cacheSegment(ref)
    );
  }

  private expectedFor(ref: string): string | undefined {
    if (this.expected) return this.expected;
    if (!this.embeddedRoot) return undefined;
    try {
      const anchored = resolveEmbeddedTemplateRoot(this.embeddedRoot);
      const manifest = readIntegrityManifest(anchored);
      return manifest[`${this.repo}@${ref}`];
    } catch {
      return undefined;
    }
  }

  private isDefaultRequest(ref: string): boolean {
    return (
      this.repo === DEFAULT_TEMPLATE_SOURCE.repo &&
      this.path === DEFAULT_TEMPLATE_SOURCE.path &&
      ref === DEFAULT_TEMPLATE_SOURCE.ref
    );
  }

  /**
   * @description Resolves the embedded fallback template and its integrity.
   * @summary Embedded-tree verification trusts `integrity.json` only when the
   * resolved root equals the explicit `embeddedRoot` anchor. When no anchor is
   * configured, or the resolved root differs from it, the manifest is not
   * trusted and the resolution reports `verified: false` instead of claiming a
   * digest match for an unanchored tree.
   * @param {string} ref Ref recorded on the resolution.
   * @param {string} reason Why the embedded fallback was chosen.
   * @returns {TemplateResolution} The embedded resolution and integrity state.
   * @method
   */
  private embedded(ref: string, reason: string): TemplateResolution {
    const root = resolveEmbeddedTemplateRoot(this.embeddedRoot);
    const anchoredRoot = this.embeddedRoot ? resolve(this.embeddedRoot) : undefined;
    const expected =
      anchoredRoot && anchoredRoot === root
        ? readIntegrityManifest(root)[`embedded:v2`]
        : undefined;
    const integrity = verifyIntegrity(root, expected, `embedded template v2`);
    return this.remember({
      root,
      repo: DEFAULT_TEMPLATE_SOURCE.repo,
      path: DEFAULT_TEMPLATE_SOURCE.path,
      ref,
      origin: "embedded",
      fallback: true,
      integrity,
      reason,
    });
  }

  private fromCache(ref: string): TemplateResolution | undefined {
    const cacheDir = this.cacheDir(ref);
    if (!existsSync(join(cacheDir, "template.json"))) return undefined;
    const integrity = verifyIntegrity(
      cacheDir,
      this.expectedFor(ref),
      `cached template ${this.repo}@${ref}`
    );
    return this.remember({
      root: cacheDir,
      repo: this.repo,
      path: this.path,
      ref,
      origin: "cache",
      fallback: false,
      integrity,
    });
  }

  /**
   * @description Resolves the template from cache, network, or embedded copy.
   * @summary Without `offline`, a cached tree wins, then the GitHub tarball is
   * downloaded and cached. On failure the default request falls back to the
   * embedded template and other requests fall back to the cache. With
   * `offline`, only the cache and (for the default request) the embedded copy
   * are used.
   * @param {TemplateSourceOptions} [options] Per-call overrides.
   * @returns {Promise<TemplateResolution>} The resolved template.
   * @throws {PluginError} When offline with no cache, a non-default ref has no
   * explicit or manifest-pinned digest, integrity fails, or the download fails
   * with no fallback.
   */
  async resolve(options: TemplateSourceOptions = {}): Promise<TemplateResolution> {
    const ref = options.ref ?? this.ref;
    if (!this.isDefaultRequest(ref) && !this.expectedFor(ref)) {
      throw new PluginError(
        `Custom template ref "${this.repo}@${ref}" requires an explicit ` +
          `SHA-256 integrity digest (--template-integrity) because it is not ` +
          `covered by the pinned integrity manifest`
      );
    }
    if (!options.offline) {
      const cached = this.fromCache(ref);
      if (cached) return cached;
    }
    if (options.offline) {
      const cached = this.fromCache(ref);
      if (cached) return cached;
      if (this.isDefaultRequest(ref)) {
        return this.embedded(ref, "offline and not cached");
      }
      throw new PluginError(
        `Offline template "${this.repo}@${ref}" is not cached`
      );
    }

    mkdirSync(this.cacheRoot, { recursive: true });
    const cacheDir = this.cacheDir(ref);
    const temp = mkdtempSync(join(this.cacheRoot, ".tmp-"));
    const url = `https://codeload.github.com/${this.repo}/tar.gz/${ref}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        redirect: "follow",
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} for ${url}`);
      }
      const bytes = await readResponseCapped(response, this.maxDownloadBytes);
      extractTarGz(bytes, temp, this.maxUncompressedBytes);
      const root = this.path ? join(temp, this.path) : temp;
      assertTemplateRoot(root, `${this.repo}@${ref}`);
      const staging = mkdtempSync(join(this.cacheRoot, ".stage-"));
      for (const file of listFiles(root)) {
        const target = join(staging, toPosix(relative(root, file)));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(file));
      }
      rmSync(cacheDir, { recursive: true, force: true });
      mkdirSync(dirname(cacheDir), { recursive: true });
      renameSync(staging, cacheDir);
      const integrity = verifyIntegrity(
        cacheDir,
        this.expectedFor(ref),
        `template ${this.repo}@${ref}`
      );
      writeFileSync(
        join(cacheDir, ".decaf-template.json"),
        `${JSON.stringify(
          {
            repo: this.repo,
            path: this.path,
            ref,
            digest: integrity.digest,
            fetchedAt: new Date().toISOString(),
          },
          null,
          2
        )}\n`
      );
      return this.remember({
        root: cacheDir,
        repo: this.repo,
        path: this.path,
        ref,
        origin: "network",
        fallback: false,
        integrity,
      });
    } catch (error: unknown) {
      if (
        error instanceof PluginError &&
        /(integrity check failed|exceeds the \d+-byte .*limit)/i.test(
          error.message
        )
      ) {
        throw error;
      }
      if (this.isDefaultRequest(ref)) {
        return this.embedded(
          ref,
          error instanceof Error ? error.message : String(error)
        );
      }
      const cached = this.fromCache(ref);
      if (cached) return cached;
      throw new PluginError(
        `Failed to fetch template "${this.repo}@${ref}" from ${url}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      clearTimeout(timer);
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

/**
 * @description Parses a `github:owner/repo#ref` source selector.
 * @param {string} source Source selector.
 * @returns {{ repo: string; ref?: string }} Parsed repository and optional ref.
 * @throws {PluginError} When the selector does not match the expected form.
 * @function parseGithubSource
 * @memberOf module:create-decaf-plugin
 */
export function parseGithubSource(source: string): { repo: string; ref?: string } {
  const match = /^github:([^#]+)(?:#(?<ref>.+))?$/.exec(source);
  if (!match) {
    throw new PluginError(
      `Invalid GitHub template source "${source}"; expected github:owner/repo#ref`
    );
  }
  return { repo: match[1], ref: match.groups?.ref };
}

/**
 * @description Creates a template source from a selection.
 * @summary Chooses the source kind from the selection: a `github:` selector
 * yields a {@link GithubTemplateSource}, an existing directory yields a
 * {@link LocalTemplateSource}, and an existing file yields a
 * {@link LocalTarballTemplateSource}. No selector yields the default GitHub
 * source.
 * @param {TemplateSourceSelection} [selection] Source selection.
 * @returns {TemplateSource} The configured source.
 * @throws {PluginError} When a selector is set but the path does not exist or is
 * neither a directory nor a file.
 * @function createTemplateSource
 * @memberOf module:create-decaf-plugin
 */
export function createTemplateSource(
  selection: TemplateSourceSelection = {}
): TemplateSource {
  const { source } = selection;
  if (source?.startsWith("github:")) {
    const parsed = parseGithubSource(source);
    return new GithubTemplateSource({
      repo: parsed.repo,
      path: selection.templatePath ?? "",
      ref: selection.ref ?? parsed.ref ?? DEFAULT_TEMPLATE_SOURCE.ref,
      cacheRoot: selection.cacheRoot,
      integrity: selection.integrity,
      fetchImpl: selection.fetchImpl,
      timeoutMs: selection.timeoutMs,
      embeddedRoot: selection.embeddedRoot,
      maxDownloadBytes: selection.maxDownloadBytes,
      maxUncompressedBytes: selection.maxUncompressedBytes,
    });
  }
  if (source) {
    const path = resolve(source);
    if (!existsSync(path)) {
      throw new PluginError(`Template source "${source}" does not exist`);
    }
    const info = statSync(path);
    if (info.isDirectory()) {
      return new LocalTemplateSource({
        root: path,
        ref: selection.ref,
        integrity: selection.integrity,
      });
    }
    if (info.isFile()) {
      return new LocalTarballTemplateSource({
        tarball: path,
        cacheRoot: selection.cacheRoot,
        ref: selection.ref,
        integrity: selection.integrity,
        maxUncompressedBytes: selection.maxUncompressedBytes,
      });
    }
    throw new PluginError(
      `Template source "${source}" must be a directory or a .tar.gz tarball`
    );
  }
  return new GithubTemplateSource({
    repo: DEFAULT_TEMPLATE_SOURCE.repo,
    path: selection.templatePath ?? DEFAULT_TEMPLATE_SOURCE.path,
    ref: selection.ref ?? DEFAULT_TEMPLATE_SOURCE.ref,
    cacheRoot: selection.cacheRoot,
    integrity: selection.integrity,
    fetchImpl: selection.fetchImpl,
    timeoutMs: selection.timeoutMs,
    embeddedRoot: selection.embeddedRoot,
    maxDownloadBytes: selection.maxDownloadBytes,
    maxUncompressedBytes: selection.maxUncompressedBytes,
  });
}

/**
 * @description Reports whether a path is a template root directory.
 * @summary True only when the path is a directory that contains `template.json`;
 * any filesystem error returns `false`.
 * @param {string} path Path to test.
 * @returns {boolean} `true` when the path is a template directory.
 * @function isTemplateDirectory
 * @memberOf module:create-decaf-plugin
 */
export function isTemplateDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && existsSync(join(path, "template.json"));
  } catch {
    return false;
  }
}
