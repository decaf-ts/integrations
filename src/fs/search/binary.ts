import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { SearchBinaryMissingError } from "./errors";
import type { RipgrepBinaryOptions } from "./types";

const MAX_ANCESTOR_LOOKUPS = 12;

export function ripgrepPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  return `${platform}-${arch}`;
}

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

export function resolveRipgrepBinary(
  options: RipgrepBinaryOptions = {}
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const executable = ripgrepExecutableName(platform);
  const directory = ripgrepPlatformKey(platform, arch);
  const override =
    options.binaryPath ??
    env.DECAF_RIPGREP_BINARY ??
    env.HARNESS_RIPGREP_BINARY;
  if (typeof override === "string" && override.trim().length > 0) {
    const absolute = resolve(override);
    if (!existsSync(absolute)) {
      throw new SearchBinaryMissingError(
        `configured ripgrep binary "${absolute}" does not exist`
      );
    }
    return absolute;
  }

  const roots = new Set<string>();
  const moduleDir = moduleDirectory();
  if (moduleDir !== undefined) addAncestors(roots, moduleDir);
  addResolvedPackageRoots(roots);
  addAncestors(roots, process.cwd());
  if (options.cwd !== undefined) addAncestors(roots, options.cwd);

  for (const root of roots) {
    for (const candidate of candidatePaths(root, directory, executable)) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  throw new SearchBinaryMissingError(
    `no packaged ripgrep executable was found for "${directory}" (${executable}); ` +
      `add it under integrations/src/assets/ripgrep/${directory}/${executable}. ` +
      `The search module never falls back to a host-installed rg.`
  );
}
