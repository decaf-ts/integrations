import type {
  CommandBuildOptions,
  GlobSearchInput,
  GrepSearchInput,
} from "./types";

const VCS_DIRECTORIES = [".git", ".hg", ".svn", ".bzr", ".jj"];

function exclusionGlobs(
  input: GlobSearchInput | GrepSearchInput
): string[] {
  const globs: string[] = [];
  if (!input.includeNodeModules) {
    globs.push("!**/node_modules/**", "!node_modules/**");
  }
  for (const directory of VCS_DIRECTORIES) {
    globs.push(`!**/${directory}/**`, `!${directory}/**`);
  }
  for (const raw of input.exclude ?? []) {
    const pattern = raw.startsWith("!") ? raw.slice(1) : raw;
    if (pattern.trim().length > 0) globs.push(`!${pattern}`);
  }
  return globs;
}

function ignoreFileArgs(options: CommandBuildOptions): string[] {
  return (options.ignoreFiles ?? [])
    .filter((file) => file.trim().length > 0)
    .map((file) => `--ignore-file=${file}`);
}

function ignoreGlobArgs(
  options: CommandBuildOptions,
  enabled: boolean
): string[] {
  if (!enabled) return [];
  return (options.ignoreGlobs ?? []).map((glob) => `--glob=${glob}`);
}

function visibilityArgs(
  input: GlobSearchInput | GrepSearchInput
): string[] {
  const args: string[] = [];
  if (input.hidden) args.push("--hidden");
  if (input.noIgnore) args.push("--no-ignore");
  return args;
}

export function buildGlobCommand(
  input: GlobSearchInput,
  options: CommandBuildOptions = {}
): string[] {
  const args = [
    "--files",
    "--no-config",
    "--color=never",
    ...ignoreFileArgs(options),
    ...visibilityArgs(input),
    `--glob=${input.pattern}`,
    ...ignoreGlobArgs(options, true),
  ];
  for (const glob of exclusionGlobs(input)) args.push(`--glob=${glob}`);
  if (input.path !== undefined) args.push("--", input.path);
  return args;
}

export function buildGrepCommand(
  input: GrepSearchInput,
  options: CommandBuildOptions = {}
): string[] {
  const args = [
    "--json",
    "--no-config",
    "--color=never",
    ...ignoreFileArgs(options),
    ...visibilityArgs(input),
    `--regexp=${input.pattern}`,
  ];
  if (input.include !== undefined) args.push(`--glob=${input.include}`);
  args.push(...ignoreGlobArgs(options, input.include !== undefined));
  for (const glob of exclusionGlobs(input)) args.push(`--glob=${glob}`);
  if (input.path !== undefined) args.push("--", input.path);
  return args;
}
