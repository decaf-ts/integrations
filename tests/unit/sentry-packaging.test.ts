import {
  describe,
  expect,
  it,
} from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isSentryExtensionsInstalled } from "../../src/sentry";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      files.push(...sourceFiles(full));
    } else if (full.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

const SENTRY_SOURCES = sourceFiles(join(ROOT, "src/sentry"));
const SENTRY_ANGULAR_SOURCES = sourceFiles(join(ROOT, "src/sentry/angular"));

describe("Sentry packaging and source constraints", () => {
  it("registers the transactional Decoration extension on import", () => {
    expect(isSentryExtensionsInstalled()).toBe(true);
  });

  it("has no static @sentry/node import or require in sentry sources", () => {
    const staticPatterns = [
      /import\s+(?:type\s+)?[^;]*?\bfrom\s*["']@sentry\/node["']/,
      /import\s*\(\s*["']@sentry\/node["']\s*\)/,
      /require\s*\(\s*["']@sentry\/node["']\s*\)/,
    ];
    for (const file of SENTRY_SOURCES) {
      const content = readFileSync(file, "utf8");
      for (const pattern of staticPatterns) {
        expect(content).not.toMatch(pattern);
      }
    }
  });

  it("keeps sentry sources free of for-http, for-nest, for-angular and core source imports", () => {
    const forbidden = /from\s*["'](@decaf-ts\/(?:for-http|for-nest|for-angular)|\.\.\/\.\.\/(?:core|db-decorators))[^"']*["']/;
    for (const file of SENTRY_SOURCES) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(forbidden);
    }
  });

  it("keeps angular sentry sources free of static @sentry/* imports and requires", () => {
    const staticPatterns = [
      /import\s+(?:type\s+)?[^;]*?\bfrom\s*["']@sentry\/[^"']+["']/,
      /import\s*\(\s*["']@sentry\/[^"']+["']\s*\)/,
      /require\s*\(\s*["']@sentry\/[^"']+["']\s*\)/,
    ];
    for (const file of SENTRY_ANGULAR_SOURCES) {
      const content = readFileSync(file, "utf8");
      for (const pattern of staticPatterns) {
        expect(content).not.toMatch(pattern);
      }
    }
  });

  it("keeps the root barrel free of Sentry exports and imports", () => {
    const rootIndex = readFileSync(join(ROOT, "src/index.ts"), "utf8");
    expect(rootIndex).not.toMatch(/sentry/i);
  });

  it("declares the sentry exports, optional peers and sideEffects entries", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8")
    );
    for (const subpath of [
      "./sentry",
      "./sentry/angular",
      "./sentry/nest",
      "./sentry/http",
    ]) {
      expect(pkg.exports[subpath]).toBeDefined();
      expect(pkg.exports[subpath].import.default).toMatch(
        /^\.\/lib\/esm\/sentry\//
      );
      expect(pkg.exports[subpath].require.default).toMatch(
        /^\.\/lib\/cjs\/sentry\//
      );
    }
    expect(pkg.exports["./sentry/angular"].import.types).toBe(
      "./lib/types/sentry/angular/index.d.mts"
    );
    expect(pkg.exports["./sentry/angular"].require.types).toBe(
      "./lib/types/sentry/angular/index.d.cts"
    );
    expect(pkg.exports["./sentry/angular"].default).toBe(
      "./lib/esm/sentry/angular/index.js"
    );

    const pinnedPeers: Record<string, string> = {
      "@angular/core": "^21.2.0",
      "@angular/router": "^21.2.0",
      "@sentry/angular": "^11.30.0",
      "@sentry/browser": "^11.30.0",
      "@sentry/node": "^11.30.0",
    };
    for (const [peer, version] of Object.entries(pinnedPeers)) {
      expect(pkg.peerDependencies[peer]).toBe(version);
      expect(pkg.peerDependenciesMeta[peer]).toEqual({ optional: true });
    }
    expect(Array.isArray(pkg.sideEffects)).toBe(true);
    for (const entry of [
      "./lib/esm/sentry/index.js",
      "./lib/cjs/sentry/index.cjs",
      "./lib/esm/sentry/transactional.js",
      "./lib/cjs/sentry/transactional.cjs",
      "./lib/esm/sentry/angular/index.js",
      "./lib/cjs/sentry/angular/index.cjs",
    ]) {
      expect(pkg.sideEffects).toContain(entry);
    }
  });
});
