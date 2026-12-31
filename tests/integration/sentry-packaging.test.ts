import { describe, expect, it } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

function runNode(args: string[]): { stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "", NODE_NO_WARNINGS: "1" },
  });
  if (result.status !== 0) {
    throw new Error(
      `node ${args.join(" ")} exited ${result.status}:\n${result.stdout}\n${result.stderr}`
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function lastJsonLine(stdout: string): any {
  const line = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((candidate) => candidate.startsWith("__RESULT__"));
  if (!line) throw new Error(`missing result line:\n${stdout}`);
  return JSON.parse(line.slice("__RESULT__".length));
}

describe("Sentry built package import isolation (requires npm run build)", () => {
  it("has built targets for the sentry exports", () => {
    for (const relative of [
      "lib/esm/sentry/index.js",
      "lib/cjs/sentry/index.cjs",
      "lib/esm/sentry/nest/index.js",
      "lib/cjs/sentry/nest/index.cjs",
      "lib/esm/sentry/http/index.js",
      "lib/cjs/sentry/http/index.cjs",
      "lib/esm/sentry/angular/index.js",
      "lib/cjs/sentry/angular/index.cjs",
      "lib/types/sentry/angular/index.d.mts",
      "lib/types/sentry/angular/index.d.cts",
    ]) {
      expect(existsSync(join(ROOT, relative))).toBe(true);
    }
  });

  it("imports root and sentry entrypoints in CJS without loading @sentry/* or Angular", () => {
    const script = `
      const Module = require("node:module");
      const originalLoad = Module._load;
      const sentryAttempts = [];
      const angularAttempts = [];
      Module._load = function (request, ...rest) {
        const specifier = String(request);
        if (specifier.startsWith("@sentry/")) sentryAttempts.push(specifier);
        if (specifier.startsWith("@angular/") || specifier === "@decaf-ts/for-angular") {
          angularAttempts.push(specifier);
        }
        return originalLoad.call(this, request, ...rest);
      };
      const root = require(${JSON.stringify(join(ROOT, "lib/cjs/index.cjs"))});
      const sentry = require(${JSON.stringify(
        join(ROOT, "lib/cjs/sentry/index.cjs")
      )});
      require(${JSON.stringify(join(ROOT, "lib/cjs/sentry/nest/index.cjs"))});
      require(${JSON.stringify(join(ROOT, "lib/cjs/sentry/http/index.cjs"))});
      console.log("__RESULT__" + JSON.stringify({
        rootSentryKeys: Object.keys(root).filter((key) => /sentry/i.test(key)),
        sentryExportCount: Object.keys(sentry).length,
        angularKeys: Object.keys(sentry).filter((key) =>
          /Angular|DecafSentryErrorHandler|SentryNavigationInstrumentation|provideDecafSentryAngular/.test(key)
        ),
        installed: sentry.isSentryExtensionsInstalled(),
        runtimeLoaded: Boolean(sentry.getSentryRuntime()),
        sentryAttempts,
        angularAttempts,
      }));
    `;
    const { stdout } = runNode(["-e", script]);
    const result = lastJsonLine(stdout);
    expect(result.rootSentryKeys).toEqual([]);
    expect(result.sentryExportCount).toBeGreaterThan(0);
    expect(result.angularKeys).toEqual([]);
    expect(result.installed).toBe(true);
    expect(result.runtimeLoaded).toBe(false);
    expect(result.sentryAttempts).toEqual([]);
    expect(result.angularAttempts).toEqual([]);
  });

  it("imports root and sentry entrypoints in ESM without resolving @sentry/* or Angular", () => {
    const urls = {
      root: pathToFileURL(join(ROOT, "lib/esm/index.js")).href,
      sentry: pathToFileURL(join(ROOT, "lib/esm/sentry/index.js")).href,
      nest: pathToFileURL(join(ROOT, "lib/esm/sentry/nest/index.js")).href,
      http: pathToFileURL(join(ROOT, "lib/esm/sentry/http/index.js")).href,
    };
    const script = `
      import module from "node:module";
      const sentryAttempts = [];
      const angularAttempts = [];
      if (typeof module.registerHooks === "function") {
        module.registerHooks({
          resolve(specifier, context, nextResolve) {
            const value = String(specifier);
            if (value.startsWith("@sentry/")) sentryAttempts.push(value);
            if (value.startsWith("@angular/") || value === "@decaf-ts/for-angular") {
              angularAttempts.push(value);
            }
            return nextResolve(specifier, context);
          },
        });
      }
      const root = await import(${JSON.stringify(urls.root)});
      const sentry = await import(${JSON.stringify(urls.sentry)});
      await import(${JSON.stringify(urls.nest)});
      await import(${JSON.stringify(urls.http)});
      console.log("__RESULT__" + JSON.stringify({
        rootSentryKeys: Object.keys(root).filter((key) => /sentry/i.test(key)),
        sentryExportCount: Object.keys(sentry).length,
        angularKeys: Object.keys(sentry).filter((key) =>
          /Angular|DecafSentryErrorHandler|SentryNavigationInstrumentation|provideDecafSentryAngular/.test(key)
        ),
        installed: sentry.isSentryExtensionsInstalled(),
        runtimeLoaded: Boolean(sentry.getSentryRuntime()),
        sentryAttempts,
        angularAttempts,
      }));
    `;
    const { stdout } = runNode(["--input-type=module", "-e", script]);
    const result = lastJsonLine(stdout);
    expect(result.rootSentryKeys).toEqual([]);
    expect(result.sentryExportCount).toBeGreaterThan(0);
    expect(result.angularKeys).toEqual([]);
    expect(result.installed).toBe(true);
    expect(result.runtimeLoaded).toBe(false);
    expect(result.sentryAttempts).toEqual([]);
    expect(result.angularAttempts).toEqual([]);
  });
});
