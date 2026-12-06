export interface GlobSearchInput {
  pattern: string;
  path?: string;
  exclude?: readonly string[];
  hidden?: boolean;
  noIgnore?: boolean;
  includeNodeModules?: boolean;
}

export interface GrepSearchInput {
  pattern: string;
  path?: string;
  include?: string;
  exclude?: readonly string[];
  hidden?: boolean;
  noIgnore?: boolean;
  includeNodeModules?: boolean;
}

export interface SearchRunOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
  maxResults?: number;
  maxMatches?: number;
  maxLineBytes?: number;
}

export interface GlobSearchResult {
  root: string;
  paths: string[];
  total: number;
  truncated: boolean;
}

export interface GrepMatch {
  path: string;
  lineNumber: number;
  line: string;
}

export interface GrepSearchResult {
  root: string;
  matches: GrepMatch[];
  total: number;
  truncated: boolean;
}

export interface RipgrepSearchOptions {
  binaryPath?: string;
  cwd?: string;
  timeoutMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
  maxResults?: number;
  maxMatches?: number;
  maxLineBytes?: number;
}

export interface RipgrepBinaryOptions {
  binaryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_SEARCH_MAX_RESULTS = 1000;
export const DEFAULT_SEARCH_MAX_MATCHES = 250;
export const DEFAULT_SEARCH_MAX_LINE_BYTES = 2000;
export const DEFAULT_SEARCH_MAX_OUTPUT_BYTES = 20_000_000;
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
export const DEFAULT_SEARCH_GRACE_MS = 3_000;

export interface CommandBuildOptions {
  ignoreFiles?: readonly string[];
  ignoreGlobs?: readonly string[];
}
