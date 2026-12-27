import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  ripgrepCachePath,
  ripgrepExecutableName,
} from "../../../../src/fs/search/binary";

function executableFile(candidate: string | undefined): string | undefined {
  if (!candidate || candidate.trim().length === 0) return undefined;
  try {
    if (!statSync(candidate).isFile()) return undefined;
    accessSync(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

function binaryFromPath(): string | undefined {
  const executable = ripgrepExecutableName();
  const directories = (process.env.PATH ?? "").split(delimiter);
  for (const directory of directories) {
    const found = executableFile(join(directory, executable));
    if (found) return found;
  }
  return undefined;
}

/**
 * Locates a real ripgrep executable for search tests without any network
 * access: an explicit env override first, then an already-populated decaf
 * cache, then the host `rg` on PATH. The resolved path is installed as
 * `DECAF_RIPGREP_BINARY` so tests exercise the production override path rather
 * than the on-demand downloader.
 */
export function installTestRipgrepBinary(): () => void {
  const previous = process.env.DECAF_RIPGREP_BINARY;
  if (executableFile(previous)) {
    return () => {
      if (previous === undefined) delete process.env.DECAF_RIPGREP_BINARY;
      else process.env.DECAF_RIPGREP_BINARY = previous;
    };
  }

  const resolved =
    executableFile(process.env.HARNESS_RIPGREP_BINARY) ??
    executableFile(ripgrepCachePath()) ??
    binaryFromPath();

  if (!resolved) {
    throw new Error(
      "no ripgrep executable available for search tests; set DECAF_RIPGREP_BINARY or pre-populate the decaf ripgrep cache"
    );
  }

  process.env.DECAF_RIPGREP_BINARY = resolved;
  return () => {
    if (previous === undefined) delete process.env.DECAF_RIPGREP_BINARY;
    else process.env.DECAF_RIPGREP_BINARY = previous;
  };
}
