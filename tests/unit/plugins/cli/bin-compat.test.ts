/**
 * @module integrations/tests/unit/plugins/cli/bin-compat.test
 * @summary Backwards-compatibility coverage for the published CLI: the
 * `create-decaf-plugin` bin shim still runs `--help`, both package bin names
 * point at it, and `npm pack --dry-run` ships the shim and the embedded v2
 * template manifest.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_ROOT = resolve(HERE, "../../../..");
const BIN_PATH = join(INTEGRATIONS_ROOT, "bin/create-decaf-plugin.mjs");
const PACKAGE_JSON = join(INTEGRATIONS_ROOT, "package.json");

describe("create-decaf-plugin bin", () => {
  it("runs --help through the published shim and exits 0", () => {
    const stdout = execFileSync(process.execPath, [BIN_PATH, "--help"], {
      cwd: INTEGRATIONS_ROOT,
      encoding: "utf8",
    });

    expect(stdout).toContain("Usage:");
    expect(stdout).toContain("create-decaf-plugin");
  });

  it("maps both package bin names to the shim", () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));

    expect(pkg.bin["create-decaf-plugin"]).toBe("./bin/create-decaf-plugin.mjs");
    expect(pkg.bin["decaf-plugin"]).toBe("./bin/create-decaf-plugin.mjs");
  });

  it("packs the shim and the embedded v2 template manifest", () => {
    const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: INTEGRATIONS_ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180_000,
    });
    const [result] = JSON.parse(stdout) as Array<{
      files: Array<{ path: string }>;
    }>;
    const packed = new Set(result.files.map((file) => file.path));

    expect(packed.has("bin/create-decaf-plugin.mjs")).toBe(true);
    expect(packed.has("templates/plugin/v2/template.json")).toBe(true);
  });
});
