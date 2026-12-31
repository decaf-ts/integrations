import { describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FEATURE_FLAGS_SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/feature-flags"
);

const LITERAL_REDIS_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']redis["']/;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...sourceFiles(full));
    } else if (full.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("feature-flags redis optional peer handling", () => {
  it("never resolves the optional redis peer through a bundler-visible literal import", () => {
    const offenders = sourceFiles(FEATURE_FLAGS_SRC)
      .filter((file) => LITERAL_REDIS_IMPORT.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(FEATURE_FLAGS_SRC, file));

    expect(offenders).toEqual([]);
  });

  it("loads redis lazily through a specifier the bundler is told to ignore", () => {
    const source = readFileSync(
      path.join(FEATURE_FLAGS_SRC, "invalidation/RedisPubSubInvalidation.ts"),
      "utf8"
    );

    expect(source).toMatch(
      /import\(\s*\/\*\s*@vite-ignore\s*\*\/\s*REDIS_SPECIFIER\s*\)/
    );
    expect(source).toMatch(/const\s+REDIS_SPECIFIER\s*=\s*["']redis["']/);
  });
});
