import {
  accessSync,
  chmodSync,
  constants,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  ripgrepCachePath,
  ripgrepExecutableName,
} from "../../../../src/fs/search/binary";

const STUB_SOURCE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

function expandBraces(pattern) {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1) return [pattern];
  const before = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const after = pattern.slice(close + 1);
  const results = [];
  for (const part of body.split(",")) {
    for (const expanded of expandBraces(before + part + after)) {
      results.push(expanded);
    }
  }
  return results;
}

function globToRegExp(glob) {
  let pattern = glob;
  let anchored = false;
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.slice(1);
  }
  const hasSlash = pattern.includes("/");
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) {
        throw new Error("unclosed character class");
      }
      source += pattern.slice(i, close + 1);
      i = close;
    } else if (".+^$()|\\{}".includes(char)) {
      source += "\\" + char;
    } else {
      source += char;
    }
  }
  source += "$";
  return { regex: new RegExp(source), basename: !anchored && !hasSlash };
}

function toCommandGlob(raw) {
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
  let glob;
  if (value.startsWith("**/") || value.includes("/")) {
    glob = "/" + value + suffix;
  } else if (/[*?[\]{}\\]/.test(value)) {
    glob = "**/" + value + suffix;
  } else {
    glob = "/" + value + suffix;
  }
  return negated ? glob : "!" + glob;
}

function loadIgnoreGlobs(files) {
  const globs = [];
  for (const file of files) {
    let contents;
    try {
      contents = fs.readFileSync(file, "utf8");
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

function compileGlobs(globs) {
  return globs.map((raw) => {
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    const matchers = expandBraces(pattern).map((item) => {
      try {
        return globToRegExp(item);
      } catch (error) {
        throw new Error(
          "error parsing glob '" + raw + "': " + error.message
        );
      }
    });
    return { negated, matchers };
  });
}

function matches(matcher, relativePath) {
  const target = matcher.basename
    ? path.posix.basename(relativePath)
    : relativePath;
  return matcher.regex.test(target);
}

function collectFiles(cwd, roots, hidden, compiled) {
  const files = [];
  const hasPositive = compiled.some((item) => !item.negated);
  const includes = compiled.filter((item) => !item.negated);
  const excludes = compiled.filter((item) => item.negated);
  const visit = (absolute) => {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(absolute).sort()) {
        if (!hidden && entry.startsWith(".")) continue;
        visit(path.join(absolute, entry));
      }
      return;
    }
    if (!stat.isFile()) return;
    const relativePath = path
      .relative(cwd, absolute)
      .split(path.sep)
      .join("/");
    if (matchesAny(includes, relativePath) === false && hasPositive) return;
    if (matchesAny(excludes, relativePath)) return;
    files.push(relativePath);
  };
  for (const root of roots) visit(root);
  return files.sort();
}

function matchesAny(items, relativePath) {
  for (const item of items) {
    for (const matcher of item.matchers) {
      if (matches(matcher, relativePath)) return true;
    }
  }
  return false;
}

function main() {
  const args = process.argv.slice(2);
  let mode = null;
  let hidden = false;
  let regexpSource;
  const globs = [];
  const ignoreFiles = [];
  const paths = [];
  let endOptions = false;
  for (const arg of args) {
    if (endOptions) {
      paths.push(arg);
    } else if (arg === "--") {
      endOptions = true;
    } else if (arg === "--files") {
      mode = "files";
    } else if (arg === "--json") {
      mode = "json";
    } else if (arg === "--hidden") {
      hidden = true;
    } else if (arg.startsWith("--ignore-file=")) {
      ignoreFiles.push(arg.slice("--ignore-file=".length));
    } else if (arg.startsWith("--glob=")) {
      globs.push(arg.slice("--glob=".length));
    } else if (arg.startsWith("--regexp=")) {
      regexpSource = arg.slice("--regexp=".length);
    } else if (!arg.startsWith("-")) {
      paths.push(arg);
    }
  }

  try {
    const compiled = compileGlobs([...globs, ...loadIgnoreGlobs(ignoreFiles)]);
    let regexp;
    if (mode === "json") {
      try {
        regexp = new RegExp(regexpSource || "");
      } catch (error) {
        throw new Error("regex parse error: " + error.message);
      }
    }
    const cwd = process.cwd();
    const roots = paths.length
      ? paths.map((item) => path.resolve(cwd, item))
      : [cwd];
    const files = collectFiles(cwd, roots, hidden, compiled);
    if (mode === "files") {
      if (files.length === 0) return 1;
      process.stdout.write(files.join("\n") + "\n");
      return 0;
    }
    if (mode === "json") {
      let output = "";
      for (const file of files) {
        const lines = fs
          .readFileSync(path.join(cwd, file), "utf8")
          .split("\n");
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if (line.length === 0 && index === lines.length - 1) continue;
          if (regexp.test(line)) {
            output +=
              JSON.stringify({
                type: "match",
                data: {
                  path: { text: file },
                  line_number: index + 1,
                  lines: { text: line + "\n" },
                },
              }) + "\n";
          }
        }
      }
      if (output.length === 0) return 1;
      process.stdout.write(output);
      return 0;
    }
    return 2;
  } catch (error) {
    process.stderr.write("ripgrep: " + error.message + "\n");
    return 2;
  }
}

process.stdout.on("error", () => {});
process.exitCode = main();
`;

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

function restoreEnv(previous: string | undefined): void {
  if (previous === undefined) delete process.env.DECAF_RIPGREP_BINARY;
  else process.env.DECAF_RIPGREP_BINARY = previous;
}

function installStubBinary(previous: string | undefined): () => void {
  const directory = mkdtempSync(join(tmpdir(), "decaf-rg-stub-"));
  const stub = join(directory, "rg-fixture-stub.cjs");
  writeFileSync(stub, STUB_SOURCE, "utf8");
  chmodSync(stub, 0o755);
  process.env.DECAF_RIPGREP_BINARY = stub;
  return () => {
    restoreEnv(previous);
    rmSync(directory, { recursive: true, force: true });
  };
}

/**
 * Locates a real ripgrep executable for search tests without any network
 * access: an explicit env override first, then an already-populated decaf
 * cache, then the host `rg` on PATH. When the runner has no ripgrep, falls
 * back to a deterministic Node stub implementing the search surface exercised
 * by the fixture suites. The resolved path is installed as
 * `DECAF_RIPGREP_BINARY` so tests exercise the production override path rather
 * than the on-demand downloader.
 */
export function installTestRipgrepBinary(): () => void {
  const previous = process.env.DECAF_RIPGREP_BINARY;
  if (executableFile(previous)) {
    return () => restoreEnv(previous);
  }

  const resolved =
    executableFile(process.env.HARNESS_RIPGREP_BINARY) ??
    executableFile(ripgrepCachePath()) ??
    binaryFromPath();

  if (!resolved) {
    return installStubBinary(previous);
  }

  process.env.DECAF_RIPGREP_BINARY = resolved;
  return () => restoreEnv(previous);
}
