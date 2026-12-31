import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "@jest/globals";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const SRC = path.join(ROOT, "src");
const FEATURE_FLAGS = path.join(SRC, "feature-flags");
const SIBLING_ROOT = path.resolve(ROOT, "..");

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile() && /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function importsOf(file: string): string[] {
  const content = readFileSync(file, "utf8");
  const specifiers: string[] = [];
  const pattern =
    /(?:from\s+|require\(\s*|import\(\s*)["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content))) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function scanForImport(dir: string, moduleName: string): string[] {
  const hits: string[] = [];
  const pattern = new RegExp(
    `(?:from\\s*|require\\(\\s*|import\\(\\s*)["']${moduleName.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    )}["']`
  );
  if (!existsSync(dir)) return hits;
  for (const file of walk(dir)) {
    if (pattern.test(readFileSync(file, "utf8"))) hits.push(file);
  }
  return hits;
}

describe("feature-flags nest/express route-gate guardrails", () => {
  const adapterDirs = [
    path.join(FEATURE_FLAGS, "nest"),
    path.join(FEATURE_FLAGS, "express"),
  ];

  it("has no Angular, namespace, Keycloak, or auth-guard imports in the nest/express adapters", () => {
    const forbidden = [
      /^@angular\//,
      /^@decaf-ts\/for-angular(\/|$)/,
      /(^|\/)namespaces(\/|$)/,
      /keycloak/i,
      /auth-guard/i,
      /authguard/i,
    ];
    const offenders: string[] = [];
    for (const dir of adapterDirs) {
      for (const file of walk(dir)) {
        for (const specifier of importsOf(file)) {
          if (forbidden.some((pattern) => pattern.test(specifier))) {
            offenders.push(`${path.relative(ROOT, file)} -> ${specifier}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the nest and express adapters mutually isolated", () => {
    const offenders: string[] = [];
    for (const file of walk(path.join(FEATURE_FLAGS, "nest"))) {
      for (const specifier of importsOf(file)) {
        if (/(^|\/)express(\/|$)|@decaf-ts\/for-express/.test(specifier)) {
          offenders.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
    for (const file of walk(path.join(FEATURE_FLAGS, "express"))) {
      for (const specifier of importsOf(file)) {
        if (/(^|\/)nest(\/|$)|@nestjs\//.test(specifier)) {
          offenders.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(
        /(?:from\s+|require\(\s*)["']@decaf-ts\/for-express["']/
      );
    }
    expect(offenders).toEqual([]);
  });

  it("keeps for-nest and for-express sources isolated from integrations when present", () => {
    const nestSrc = path.join(SIBLING_ROOT, "for-nest", "src");
    const expressSrc = path.join(SIBLING_ROOT, "for-express", "src");
    if (existsSync(nestSrc)) {
      expect(scanForImport(nestSrc, "@decaf-ts/integrations")).toEqual([]);
    }
    if (existsSync(expressSrc)) {
      expect(scanForImport(expressSrc, "@decaf-ts/integrations")).toEqual([]);
    }
  });

  it("keeps route-gate adapter enforcement modules free of integration-specific imports", () => {
    const nestGuard = path.join(
      SIBLING_ROOT,
      "for-nest",
      "src",
      "route-gates",
      "FeatureFlagRouteGuard.ts"
    );
    const expressGates = path.join(
      SIBLING_ROOT,
      "for-express",
      "src",
      "route-gates.ts"
    );
    if (existsSync(nestGuard)) {
      expect(
        importsOf(nestGuard).filter((specifier) =>
          specifier.includes("@decaf-ts/integrations")
        )
      ).toEqual([]);
    }
    if (existsSync(expressGates)) {
      expect(
        importsOf(expressGates).filter((specifier) =>
          specifier.includes("@decaf-ts/integrations")
        )
      ).toEqual([]);
    }
  });
});
