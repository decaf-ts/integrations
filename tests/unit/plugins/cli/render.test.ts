/**
 * @module integrations/tests/unit/plugins/cli/render.test
 * @summary Regression coverage for `renderTemplateTree` source-path safety:
 * relative traversal, absolute paths, symlink escapes, and the ordinary
 * in-root render that the guards must not reject.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginError } from "@decaf-ts/ui-decorators/plugin";
import { renderTemplateTree } from "../../../../src/plugins/cli/render";
import {
  TEMPLATE_SCHEMA,
  type TemplateManifest,
} from "../../../../src/plugins/cli/template-source";

const SECRET = "TOP_SECRET: this file lives outside the template root";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "render-guard-"));
  dirs.push(dir);
  return dir;
}

function manifest(files: Record<string, string>): TemplateManifest {
  return {
    schema: TEMPLATE_SCHEMA,
    pluginApiVersion: 2,
    sdkRange: "^0.18.0",
    variables: {},
    files,
  };
}

function captureError(root: string, files: Record<string, string>): unknown {
  try {
    renderTemplateTree(root, manifest(files), {});
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected renderTemplateTree to throw");
}

afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("renderTemplateTree source containment", () => {
  it("rejects a relative traversal source without reading the outside file", () => {
    const base = tempDir();
    const root = join(base, "template");
    mkdirSync(root);
    writeFileSync(join(base, "secret.txt"), SECRET);

    const error = captureError(root, { "out.txt": "../secret.txt" });

    expect(error).toBeInstanceOf(PluginError);
    expect((error as Error).message).not.toContain("TOP_SECRET");
  });

  it("rejects an absolute source path without reading the outside file", () => {
    const base = tempDir();
    const root = join(base, "template");
    mkdirSync(root);
    const secret = join(base, "secret.txt");
    writeFileSync(secret, SECRET);

    const error = captureError(root, { "out.txt": secret });

    expect(error).toBeInstanceOf(PluginError);
    expect((error as Error).message).not.toContain("TOP_SECRET");
  });

  it("rejects a symlink inside the root that escapes to an outside file", () => {
    const base = tempDir();
    const root = join(base, "template");
    mkdirSync(root);
    const secret = join(base, "secret.txt");
    writeFileSync(secret, SECRET);
    symlinkSync(secret, join(root, "escape.txt"));

    const error = captureError(root, { "out.txt": "escape.txt" });

    expect(error).toBeInstanceOf(PluginError);
    expect((error as Error).message).not.toContain("TOP_SECRET");
  });

  it("still renders an ordinary source located inside the root", () => {
    const root = tempDir();
    writeFileSync(join(root, "valid.txt"), "Hello {{name}}");

    const rendered = renderTemplateTree(root, manifest({ "out/greeting.txt": "valid.txt" }), {
      name: "World",
    });

    expect(rendered).toEqual({ "out/greeting.txt": "Hello World" });
  });
});
