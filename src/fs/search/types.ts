/**
 * @description Input accepted by the ripgrep-backed glob search.
 * @summary Selects files by glob pattern, optionally scoped to a path and
 * filtered with exclusions. `node_modules` is excluded by default unless
 * `includeNodeModules` is set, and VCS metadata directories are always
 * excluded.
 * @interface GlobSearchInput
 * @memberOf module:integrations
 */
export interface GlobSearchInput {
  /** Glob pattern passed to ripgrep as `--glob`; must be non-empty. */
  pattern: string;
  /** Optional path restricting the search root. */
  path?: string;
  /** Additional glob patterns to exclude; a leading `!` is stripped before negation. */
  exclude?: readonly string[];
  /** Include hidden files (`--hidden`). */
  hidden?: boolean;
  /** Ignore `.gitignore`/`.ignore` files and disable ripgrep ignore handling (`--no-ignore`). */
  noIgnore?: boolean;
  /** Keep `node_modules` in the walk instead of excluding it by default. */
  includeNodeModules?: boolean;
}

/**
 * @description Input accepted by the ripgrep-backed grep search.
 * @summary Selects matches by regular expression, optionally scoped to a path,
 * a single positive include glob, and exclusion globs. `node_modules` is
 * excluded by default unless `includeNodeModules` is set, and VCS metadata
 * directories are always excluded.
 * @interface GrepSearchInput
 * @memberOf module:integrations
 */
export interface GrepSearchInput {
  /** Regular expression passed to ripgrep as `--regexp`; must be non-empty. */
  pattern: string;
  /** Optional path restricting the search root. */
  path?: string;
  /** Single positive glob restricting matched files; negated patterns are rejected. */
  include?: string;
  /** Additional glob patterns to exclude; a leading `!` is stripped before negation. */
  exclude?: readonly string[];
  /** Include hidden files (`--hidden`). */
  hidden?: boolean;
  /** Ignore `.gitignore`/`.ignore` files and disable ripgrep ignore handling (`--no-ignore`). */
  noIgnore?: boolean;
  /** Keep `node_modules` in the walk instead of excluding it by default; does not affect VCS metadata exclusions. */
  includeNodeModules?: boolean;
}

/**
 * @description Per-call overrides applied to one search execution.
 * @summary Controls the working directory, cancellation, process timeout and
 * grace period, output cap, and result limits. Unset values fall back to the
 * instance defaults configured on the search instance.
 * @interface SearchRunOptions
 * @memberOf module:integrations
 */
export interface SearchRunOptions {
  /** Working directory for the ripgrep process; overrides the instance default. */
  cwd?: string;
  /** Abort signal that cancels a running search. */
  signal?: AbortSignal;
  /** Hard process timeout in milliseconds before termination begins. */
  timeoutMs?: number;
  /** Grace period in milliseconds granted after termination signals. */
  graceMs?: number;
  /** Maximum captured stdout bytes before the run fails with output overflow. */
  maxOutputBytes?: number;
  /** Maximum glob paths returned; extra matches are clipped and flagged as truncated. */
  maxResults?: number;
  /** Maximum grep matches returned; extra matches are clipped and flagged as truncated. */
  maxMatches?: number;
  /** Maximum UTF-8 bytes kept per matched line before it is truncated with a marker. */
  maxLineBytes?: number;
}

/**
 * @description Normalized result of a glob search.
 * @summary Paths are deduplicated, sorted, and made relative to the resolved
 * working directory when they fall inside it. `total` is the count before
 * clipping to the result limit.
 * @interface GlobSearchResult
 * @memberOf module:integrations
 */
export interface GlobSearchResult {
  /** Display root: the requested path, or `"."` when none was supplied. */
  root: string;
  /** Sorted, deduplicated paths relative to the working directory. */
  paths: string[];
  /** Total number of matched paths before truncation. */
  total: number;
  /** Whether `paths` was clipped by the configured result limit. */
  truncated: boolean;
}

/**
 * @description One line-level match returned by a grep search.
 * @summary Carries the path (workdir-relative when inside the working
 * directory), the 1-based line number reported by ripgrep, and the matched
 * line text (truncated to the byte limit with a marker when too long).
 * @interface GrepMatch
 * @memberOf module:integrations
 */
export interface GrepMatch {
  /** Path of the file containing the match. */
  path: string;
  /** 1-based line number reported by ripgrep. */
  lineNumber: number;
  /** Matched line text without the trailing newline. */
  line: string;
}

/**
 * @description Normalized result of a grep search.
 * @summary Matches are sorted by path, line number, and line text. `total` is
 * the count before clipping to the match limit.
 * @interface GrepSearchResult
 * @memberOf module:integrations
 */
export interface GrepSearchResult {
  /** Display root: the requested path, or `"."` when none was supplied. */
  root: string;
  /** Sorted matched lines, clipped to the configured match limit. */
  matches: GrepMatch[];
  /** Total number of matches before truncation. */
  total: number;
  /** Whether `matches` was clipped by the configured match limit. */
  truncated: boolean;
}

/**
 * @description Construction options for a ripgrep search instance.
 * @summary Configures an optional explicit binary, the default working
 * directory, process timeout/grace period, output cap, and result limits.
 * When `binaryPath` is omitted, executions resolve the binary through
 * `ensureRipgrepBinary`, which may download and cache the pinned release.
 * @interface RipgrepSearchOptions
 * @memberOf module:integrations
 */
export interface RipgrepSearchOptions {
  /** Explicit ripgrep executable path; skips on-demand resolution when set. */
  binaryPath?: string;
  /** Default working directory for searches (defaults to `process.cwd()`). */
  cwd?: string;
  /** Default process timeout in milliseconds. */
  timeoutMs?: number;
  /** Default termination grace period in milliseconds. */
  graceMs?: number;
  /** Default maximum captured output bytes. */
  maxOutputBytes?: number;
  /** Default maximum glob paths returned. */
  maxResults?: number;
  /** Default maximum grep matches returned. */
  maxMatches?: number;
  /** Default maximum UTF-8 bytes kept per matched line. */
  maxLineBytes?: number;
}

/**
 * @description Target and discovery options for locating a ripgrep binary.
 * @summary Controls which platform/architecture binary is resolved, the
 * directories searched, the environment consulted, and the cache root. An
 * explicit `binaryPath` and an explicit `cacheDir` are trusted configuration.
 * @interface RipgrepBinaryOptions
 * @memberOf module:integrations
 */
export interface RipgrepBinaryOptions {
  /** Explicit executable path; trusted and not checksum-verified. */
  binaryPath?: string;
  /** Target platform identifier (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Target architecture identifier (defaults to `process.arch`). */
  arch?: string;
  /** Additional working directory whose ancestors are searched for packaged binaries. */
  cwd?: string;
  /** Environment map consulted for override/download/cache variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Trusted cache root overriding the environment-derived cache directory. */
  cacheDir?: string;
}

/**
 * @description Default maximum number of paths returned by a glob search.
 * @summary Used when neither the instance nor the per-call options set `maxResults`.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_MAX_RESULTS = 1000;

/**
 * @description Default maximum number of matches returned by a grep search.
 * @summary Used when neither the instance nor the per-call options set `maxMatches`.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_MAX_MATCHES = 250;

/**
 * @description Default maximum bytes retained per matched grep line.
 * @summary Used when neither the instance nor the per-call options set `maxLineBytes`.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_MAX_LINE_BYTES = 2000;

/**
 * @description Default maximum captured ripgrep stdout size in bytes.
 * @summary Used when neither the instance nor the per-call options set
 * `maxOutputBytes`; exceeding it raises an output-overflow error.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_MAX_OUTPUT_BYTES = 20_000_000;

/**
 * @description Default ripgrep process timeout in milliseconds.
 * @summary Used when neither the instance nor the per-call options set `timeoutMs`.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;

/**
 * @description Default termination grace period in milliseconds.
 * @summary Used when neither the instance nor the per-call options set `graceMs`.
 * @constant
 * @type {number}
 * @memberOf module:integrations
 */
export const DEFAULT_SEARCH_GRACE_MS = 3_000;

/**
 * @description Ignore-source options used when building ripgrep commands.
 * @summary Supplies the ignore file paths and the globs parsed from them so
 * command builders can emit `--ignore-file` and `--glob` arguments.
 * @interface CommandBuildOptions
 * @memberOf module:integrations
 */
export interface CommandBuildOptions {
  /** Ignore files passed to ripgrep via `--ignore-file`. */
  ignoreFiles?: readonly string[];
  /** Ignore globs derived from the ignore files and passed via `--glob`. */
  ignoreGlobs?: readonly string[];
}
