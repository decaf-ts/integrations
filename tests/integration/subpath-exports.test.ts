/**
 * @module integrations/tests/integration/subpath-exports
 * @summary Verifies the built package's subpath export map end to end: every
 * target file exists, the 29 newly completed subpaths load under both the CJS
 * and ESM conditions, and importing the optional-provider modules does not
 * eagerly load their optional SDKs.
 * @description Requires `npm run build` first (the build produces `lib/`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "@jest/globals";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

interface ExportTarget {
  import: { types: string; default: string };
  require: { types: string; default: string };
  default: string;
}

function packageExports(): Record<string, ExportTarget> {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).exports;
}

function runNode(args: string[], input?: string): string {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    input,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (result.status !== 0) {
    throw new Error(
      `node ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`
    );
  }
  return result.stdout;
}

describe("built subpath exports (requires npm run build)", () => {
  it("has existing built targets for every export condition", () => {
    const exports = packageExports();
    const missing: string[] = [];
    for (const [key, target] of Object.entries(exports)) {
      const targets = [
        target.import.types,
        target.import.default,
        target.require.types,
        target.require.default,
        target.default,
      ];
      for (const relative of targets) {
        const absolute = join(ROOT, relative);
        if (!existsSync(absolute) || !statSync(absolute).isFile()) {
          missing.push(`${key}: ${relative}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("smoke-loads every newly exposed subpath through require and import", () => {
    const newSubpaths = [
      "blob/core",
      "erpnext/models",
      "erpnext/payments",
      "erpnext/services",
      "feature-flags/readers",
      "fs",
      "fs/patch",
      "fs/search",
      "jobs",
      "keycloak/services",
      "kibana/builders",
      "kibana/services",
      "lsp",
      "mcp",
      "namespaces/models",
      "namespaces/rls",
      "namespaces/services",
      "plugins/sdk/kinds",
      "plugins/sdk/shared",
      "plugins/sdk/testing",
      "process",
      "pty",
      "sandbox",
      "secrets/core",
      "secrets/credentials",
      "secrets/fs",
      "secrets/model",
      "sftp/core",
      "web/providers",
    ];

    const cjsScript = `
      const require2 = require("node:module").createRequire(process.cwd() + "/package.json");
      for (const subpath of ${JSON.stringify(newSubpaths)}) {
        require2("@decaf-ts/integrations/" + subpath);
      }
      console.log("cjs-ok");
    `;
    expect(
      runNode(["-e", cjsScript], cjsScript).trim()
    ).toBe("cjs-ok");

    const esmScript = `
      for (const subpath of ${JSON.stringify(newSubpaths)}) {
        await import("@decaf-ts/integrations/" + subpath);
      }
      console.log("esm-ok");
    `;
    expect(
      runNode(["--input-type=module", "-e", esmScript], esmScript).trim()
    ).toBe("esm-ok");
  });

  it("does not eagerly load optional provider SDKs when importing provider modules", () => {
    const eager = [
      "erpnext",
      "keycloak",
      "kibana",
      "blob",
      "comms/teams",
      "secrets",
      "nest/pino",
      "fs/search",
      "namespaces/services",
    ];
    const script = `
      const require2 = require("node:module").createRequire(process.cwd() + "/package.json");
      for (const mod of ${JSON.stringify(eager)}) {
        require2("@decaf-ts/integrations/" + mod);
      }
      const forbidden = /node_modules[\\\\/](frappe-js-sdk|axios|form-data|@aws-sdk|@azure|@google-cloud|@kubernetes|@nestjs|@grpc)[\\\\/]/;
      const loaded = Object.keys(require2.cache || require.cache).filter((key) => forbidden.test(key));
      console.log(JSON.stringify(loaded));
    `;
    const loaded = JSON.parse(runNode(["-e", script], script).trim());
    expect(loaded).toEqual([]);
  });
});
