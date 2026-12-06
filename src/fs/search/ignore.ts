import { readFileSync } from "node:fs";

const GLOB_META = /[*?[\]{}\\]/;

function toCommandGlob(raw: string): string | undefined {
  let value = raw.replace(/\s+$/, "");
  if (value.length === 0) return undefined;

  let negated = false;
  if (value.startsWith("\\#") || value.startsWith("\\!")) {
    value = value.slice(1);
  } else if (value.startsWith("#")) {
    return undefined;
  } else if (value.startsWith("!")) {
    negated = true;
    value = value.slice(1);
  }
  if (value.length === 0) return undefined;

  let suffix = "";
  if (value.endsWith("/")) {
    value = value.slice(0, -1);
    suffix = "/**";
  }
  if (value.startsWith("/")) value = value.slice(1);
  if (value.length === 0) return undefined;

  let glob: string;
  if (value.startsWith("**/") || value.includes("/")) {
    glob = `/${value}${suffix}`;
  } else if (GLOB_META.test(value)) {
    glob = `**/${value}${suffix}`;
  } else {
    glob = `/${value}${suffix}`;
  }
  return negated ? glob : `!${glob}`;
}

export function readIgnoreGlobs(ignoreFiles: readonly string[]): string[] {
  const globs: string[] = [];
  for (const file of ignoreFiles) {
    let contents: string;
    try {
      contents = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of contents.split(/\r?\n/)) {
      const glob = toCommandGlob(line);
      if (glob !== undefined) globs.push(glob);
    }
  }
  return globs;
}
