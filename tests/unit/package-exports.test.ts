import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "@jest/globals";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

interface ExportTarget {
  import: { types: string; default: string };
  require: { types: string; default: string };
  default: string;
}

function packageJson(): {
  exports: Record<string, ExportTarget>;
} {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
}

function indexSubpaths(directory: string, relative = ""): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push(...indexSubpaths(join(directory, entry.name), nextRelative));
    } else if (entry.name === "index.ts") {
      result.push(relative ? `./${relative}` : ".");
    }
  }
  return result;
}

const NEW_SUBPATHS = [
  "./blob/core",
  "./erpnext/models",
  "./erpnext/payments",
  "./erpnext/services",
  "./feature-flags/readers",
  "./fs",
  "./fs/patch",
  "./fs/search",
  "./jobs",
  "./keycloak/services",
  "./kibana/builders",
  "./kibana/services",
  "./lsp",
  "./mcp",
  "./namespaces/models",
  "./namespaces/rls",
  "./namespaces/services",
  "./plugins/sdk/kinds",
  "./plugins/sdk/shared",
  "./plugins/sdk/testing",
  "./process",
  "./pty",
  "./sandbox",
  "./secrets/core",
  "./secrets/credentials",
  "./secrets/fs",
  "./secrets/model",
  "./sftp/core",
  "./web/providers",
];

describe("package.json subpath exports", () => {
  it("exports every src/**/index.ts module", () => {
    const { exports } = packageJson();
    const subpaths = indexSubpaths(join(ROOT, "src"));
    expect(subpaths.length).toBeGreaterThan(0);
    const missing = subpaths.filter((subpath) => !(subpath in exports));
    expect(missing).toEqual([]);
  });

  it("includes all 29 completed subpaths and the preserved oneppassword typo alias", () => {
    const { exports } = packageJson();
    expect(NEW_SUBPATHS).toHaveLength(29);
    for (const subpath of NEW_SUBPATHS) {
      expect(exports[subpath]).toBeDefined();
    }
    expect(exports["./secrets/oneppassword"]).toEqual(
      exports["./secrets/onepassword"]
    );
    expect(exports["./secrets/oneppassword"].require.default).toBe(
      "./lib/cjs/secrets/onepassword/index.cjs"
    );
  });

  it("maps every export to the canonical esm, cjs and types targets", () => {
    const { exports } = packageJson();
    const aliases: Record<string, string> = {
      "./secrets/oneppassword": "secrets/onepassword",
    };
    for (const [key, target] of Object.entries(exports)) {
      const subpath = aliases[key] ?? (key === "." ? "" : key.slice(2));
      const prefix = subpath ? `${subpath}/` : "";
      expect(target).toEqual({
        import: {
          types: `./lib/types/${prefix}index.d.mts`,
          default: `./lib/esm/${prefix}index.js`,
        },
        require: {
          types: `./lib/types/${prefix}index.d.cts`,
          default: `./lib/cjs/${prefix}index.cjs`,
        },
        default: `./lib/esm/${prefix}index.js`,
      });
    }
  });
});
