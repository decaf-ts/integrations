import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ProcessCancelledError,
  ProcessSpawnError,
  ProcessTimeoutError,
  runManagedProcess,
  type ProcessResult,
} from "../../process";
import { ensureRipgrepBinary } from "./binary";
import { buildGlobCommand, buildGrepCommand } from "./commands";
import { readIgnoreGlobs } from "./ignore";
import {
  SearchAbortedError,
  SearchBinaryMissingError,
  SearchError,
  SearchExecutionError,
  SearchInvalidPatternError,
  SearchOutputOverflowError,
  SearchTimeoutError,
  SearchValidationError,
} from "./errors";
import {
  parseGrepJson,
  previewLine,
  sortGlobPaths,
  sortGrepMatches,
  toWorkdirRelative,
} from "./parse";
import {
  DEFAULT_SEARCH_GRACE_MS,
  DEFAULT_SEARCH_MAX_LINE_BYTES,
  DEFAULT_SEARCH_MAX_MATCHES,
  DEFAULT_SEARCH_MAX_OUTPUT_BYTES,
  DEFAULT_SEARCH_MAX_RESULTS,
  DEFAULT_SEARCH_TIMEOUT_MS,
  type GlobSearchInput,
  type GlobSearchResult,
  type GrepSearchInput,
  type GrepSearchResult,
  type RipgrepSearchOptions,
  type SearchRunOptions,
} from "./types";

function positiveInteger(
  value: unknown,
  fallback: number,
  name: string
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new SearchValidationError(
      `search ${name} must be a positive integer, got ${String(value)}`
    );
  }
  return value as number;
}

function assertPattern(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new SearchValidationError(
      "search pattern must be a non-empty string"
    );
  }
  return value;
}

function assertPath(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SearchValidationError(
      "search path must be a non-empty string when given"
    );
  }
  return value;
}

function validateInclude(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new SearchValidationError("grep include must be a glob string");
  }
  if (value === "") return undefined;
  if (value.trim().length === 0) {
    throw new SearchValidationError("grep include must be a non-empty glob");
  }
  if (value.startsWith("!")) {
    throw new SearchValidationError(
      'grep include must be a positive glob; negated patterns ("!…") are not supported'
    );
  }
  let braceDepth = 0;
  for (const character of value) {
    if (character === "{") braceDepth += 1;
    else if (character === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (character === "," && braceDepth === 0) {
      throw new SearchValidationError(
        "grep include must be one glob, not a comma-separated list (use {a,b})"
      );
    }
  }
  return value;
}

function ignoreFilesFor(
  cwd: string,
  input: GlobSearchInput | GrepSearchInput
): string[] {
  if (input.noIgnore) return [];
  return [".gitignore", ".ignore"]
    .map((name) => join(cwd, name))
    .filter((file) => existsSync(file));
}

function displayRoot(path: string | undefined): string {
  return path === undefined || path.trim().length === 0 ? "." : path;
}

/**
 * @description Filesystem glob and grep search backed by a managed ripgrep process.
 * @summary Validates search input, builds ripgrep arguments from `.gitignore`
 * and `.ignore` files, runs ripgrep through `runManagedProcess` with timeout,
 * output-cap, and cancellation enforcement, and returns normalized results.
 * Unless an explicit `binaryPath` is configured, each execution resolves the
 * binary through {@link ensureRipgrepBinary}, which may download and cache the
 * verified pinned ripgrep release on first use. Never falls back to a
 * host-installed `rg`. Returned paths are relative to the resolved working
 * directory when inside it.
 * @param {RipgrepSearchOptions} [options={}] Default binary path, working directory, timeout, output, and result-limit settings.
 * @class RipgrepSearch
 *
 * @example
 * ```typescript
 * import { RipgrepSearch } from "@decaf-ts/integrations/fs/search";
 *
 * const search = new RipgrepSearch({ cwd: process.cwd() });
 * const { paths } = await search.glob({ pattern: "*.ts" });
 * const { matches } = await search.grep({
 *   pattern: "TODO",
 *   include: "*.ts",
 * });
 * ```
 */
export class RipgrepSearch {
  private readonly binaryPath?: string;
  private readonly defaultCwd?: string;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxResults: number;
  private readonly maxMatches: number;
  private readonly maxLineBytes: number;

  constructor(options: RipgrepSearchOptions = {}) {
    this.binaryPath = options.binaryPath;
    this.defaultCwd = options.cwd;
    this.timeoutMs = positiveInteger(
      options.timeoutMs,
      DEFAULT_SEARCH_TIMEOUT_MS,
      "timeoutMs"
    );
    this.graceMs = positiveInteger(
      options.graceMs,
      DEFAULT_SEARCH_GRACE_MS,
      "graceMs"
    );
    this.maxOutputBytes = positiveInteger(
      options.maxOutputBytes,
      DEFAULT_SEARCH_MAX_OUTPUT_BYTES,
      "maxOutputBytes"
    );
    this.maxResults = positiveInteger(
      options.maxResults,
      DEFAULT_SEARCH_MAX_RESULTS,
      "maxResults"
    );
    this.maxMatches = positiveInteger(
      options.maxMatches,
      DEFAULT_SEARCH_MAX_MATCHES,
      "maxMatches"
    );
    this.maxLineBytes = positiveInteger(
      options.maxLineBytes,
      DEFAULT_SEARCH_MAX_LINE_BYTES,
      "maxLineBytes"
    );
  }

  /**
   * @description Runs a ripgrep-backed glob search and returns normalized paths.
   * @summary Validates the pattern and optional path, respects `.gitignore` and
   * `.ignore` unless `noIgnore` is set, and executes ripgrep with the effective
   * timeout, grace period, output cap, and result limit. Exit code 1 (no
   * matches) resolves to an empty result. Paths are deduplicated, sorted, and
   * made workdir-relative when inside the working directory; `truncated`
   * reports whether `maxResults` clipped the list.
   * @param {GlobSearchInput} input Glob pattern and search filters.
   * @param {SearchRunOptions} [options={}] Per-call working directory, abort signal, timeout, and limit overrides.
   * @returns {Promise<GlobSearchResult>} Display root, sorted paths, total count before truncation, and truncation flag.
   * @throws {SearchValidationError} When the pattern or path is invalid.
   * @throws {SearchBinaryMissingError} When no verified ripgrep binary can be resolved.
   * @throws {SearchTimeoutError} When ripgrep exceeds the configured timeout.
   * @throws {SearchAbortedError} When the supplied abort signal cancels the run.
   * @throws {SearchOutputOverflowError} When output exceeds `maxOutputBytes`.
   * @throws {SearchInvalidPatternError} When ripgrep rejects the pattern or glob syntax.
   * @throws {SearchExecutionError} For other ripgrep execution failures.
   */
  async glob(
    input: GlobSearchInput,
    options: SearchRunOptions = {}
  ): Promise<GlobSearchResult> {
    const pattern = assertPattern(input?.pattern);
    const requestedPath = assertPath(input?.path);
    const normalized: GlobSearchInput = {
      ...input,
      pattern,
      ...(requestedPath !== undefined ? { path: requestedPath } : {}),
    };
    const cwd = this.cwd(options);
    const ignoreFiles = ignoreFilesFor(cwd, normalized);
    const argv = buildGlobCommand(normalized, {
      ignoreFiles,
      ignoreGlobs: readIgnoreGlobs(ignoreFiles),
    });
    const result = await this.execute(argv, cwd, options);
    const root = displayRoot(requestedPath);
    if (result.exitCode === 1) {
      return { root, paths: [], total: 0, truncated: false };
    }
    const paths = sortGlobPaths(
      [
        ...new Set(
          result.stdout
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => toWorkdirRelative(line, cwd))
        ),
      ]
    );
    const maxResults = positiveInteger(
      options.maxResults,
      this.maxResults,
      "maxResults"
    );
    return {
      root,
      paths: paths.slice(0, maxResults),
      total: paths.length,
      truncated: paths.length > maxResults,
    };
  }

  /**
   * @description Runs a ripgrep-backed grep search and returns normalized matches.
   * @summary Validates the pattern, optional path, and optional single positive
   * include glob, respects `.gitignore` and `.ignore` unless `noIgnore` is set,
   * and executes ripgrep with the effective timeout, grace period, output cap,
   * and match/line limits. Exit code 1 (no matches) resolves to an empty
   * result. Matches are sorted by path, line number, and text, made
   * workdir-relative when inside the working directory, and each line is
   * truncated to `maxLineBytes` with a marker when longer.
   * @param {GrepSearchInput} input Regular expression and search filters.
   * @param {SearchRunOptions} [options={}] Per-call working directory, abort signal, timeout, and limit overrides.
   * @returns {Promise<GrepSearchResult>} Display root, sorted matches, total count before truncation, and truncation flag.
   * @throws {SearchValidationError} When the pattern, path, or include glob is invalid.
   * @throws {SearchBinaryMissingError} When no verified ripgrep binary can be resolved.
   * @throws {SearchTimeoutError} When ripgrep exceeds the configured timeout.
   * @throws {SearchAbortedError} When the supplied abort signal cancels the run.
   * @throws {SearchOutputOverflowError} When output exceeds `maxOutputBytes`.
   * @throws {SearchInvalidPatternError} When ripgrep rejects the pattern or glob syntax.
   * @throws {SearchExecutionError} For other ripgrep execution failures, including malformed JSON output.
   */
  async grep(
    input: GrepSearchInput,
    options: SearchRunOptions = {}
  ): Promise<GrepSearchResult> {
    const pattern = assertPattern(input?.pattern);
    const requestedPath = assertPath(input?.path);
    const include = validateInclude(input?.include);
    const normalized: GrepSearchInput = {
      ...input,
      pattern,
      ...(requestedPath !== undefined ? { path: requestedPath } : {}),
      ...(include !== undefined ? { include } : {}),
    };
    const cwd = this.cwd(options);
    const ignoreFiles = ignoreFilesFor(cwd, normalized);
    const argv = buildGrepCommand(normalized, {
      ignoreFiles,
      ignoreGlobs: readIgnoreGlobs(ignoreFiles),
    });
    const result = await this.execute(argv, cwd, options);
    const root = displayRoot(requestedPath);
    if (result.exitCode === 1) {
      return { root, matches: [], total: 0, truncated: false };
    }
    const parsed = sortGrepMatches(
      parseGrepJson(result.stdout).map((match) => ({
        ...match,
        path: toWorkdirRelative(match.path, cwd),
      }))
    );
    const maxMatches = positiveInteger(
      options.maxMatches,
      this.maxMatches,
      "maxMatches"
    );
    const maxLineBytes = positiveInteger(
      options.maxLineBytes,
      this.maxLineBytes,
      "maxLineBytes"
    );
    return {
      root,
      matches: parsed.slice(0, maxMatches).map((match) => ({
        ...match,
        line: previewLine(match.line, maxLineBytes),
      })),
      total: parsed.length,
      truncated: parsed.length > maxMatches,
    };
  }

  private cwd(options: SearchRunOptions): string {
    return resolve(options.cwd ?? this.defaultCwd ?? process.cwd());
  }

  private async execute(
    argv: readonly string[],
    cwd: string,
    options: SearchRunOptions
  ): Promise<ProcessResult> {
    const binary = this.binaryPath ?? (await ensureRipgrepBinary({ cwd }));
    const timeoutMs = positiveInteger(
      options.timeoutMs,
      this.timeoutMs,
      "timeoutMs"
    );
    const graceMs = positiveInteger(options.graceMs, this.graceMs, "graceMs");
    const maxOutputBytes = positiveInteger(
      options.maxOutputBytes,
      this.maxOutputBytes,
      "maxOutputBytes"
    );
    let result: ProcessResult;
    try {
      result = await runManagedProcess({
        argv: [binary, ...argv],
        cwd,
        timeoutMs,
        graceMs,
        maxOutputBytes,
        signal: options.signal,
        stdin: "ignore",
      });
    } catch (error: unknown) {
      if (error instanceof SearchError) throw error;
      if (error instanceof ProcessTimeoutError) {
        throw new SearchTimeoutError(
          `ripgrep search timed out after ${timeoutMs}ms`
        );
      }
      if (error instanceof ProcessCancelledError) {
        throw new SearchAbortedError(
          "ripgrep search was cancelled before completion"
        );
      }
      if (error instanceof ProcessSpawnError) {
        throw new SearchBinaryMissingError(
          `failed to start the packaged ripgrep executable: ${error.message}`
        );
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new SearchExecutionError(
        `failed to execute the packaged ripgrep search: ${detail}`
      );
    }
    if (result.stdoutTruncated) {
      throw new SearchOutputOverflowError(
        `ripgrep produced more than ${maxOutputBytes} bytes of output; narrow the pattern, path, or include`
      );
    }
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw this.classifyFailure(result);
    }
    return result;
  }

  private classifyFailure(result: ProcessResult): SearchError {
    const stderr = result.stderr.trim();
    const detail = stderr.length > 0 ? `: ${stderr}` : "";
    if (/regex parse error|error parsing glob|unclosed|unrecognized/i.test(stderr)) {
      return new SearchInvalidPatternError(
        `ripgrep rejected the search pattern${detail}`
      );
    }
    if (result.exitCode === null) {
      return new SearchExecutionError(
        `ripgrep was terminated by signal ${result.signal ?? "(unknown)"}`
      );
    }
    return new SearchExecutionError(
      `ripgrep exited with code ${result.exitCode}${detail}`
    );
  }
}

/**
 * @description Creates a {@link RipgrepSearch} instance from options.
 * @summary Convenience factory equivalent to `new RipgrepSearch(options)`.
 * @param {RipgrepSearchOptions} [options={}] Default binary path, working directory, timeout, output, and result-limit settings.
 * @returns {RipgrepSearch} A configured ripgrep search instance.
 * @function createRipgrepSearch
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { createRipgrepSearch } from "@decaf-ts/integrations/fs/search";
 *
 * const search = createRipgrepSearch({ maxMatches: 100 });
 * const result = await search.grep({ pattern: "TODO" });
 * ```
 */
export function createRipgrepSearch(
  options: RipgrepSearchOptions = {}
): RipgrepSearch {
  return new RipgrepSearch(options);
}
