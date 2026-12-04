/**
 * @module integrations/tests/unit/plugins/cli/cli.test
 * @summary Unit coverage for the in-process scaffolder CLI: help and argument
 * validation, dry-run planning without writes, writes relative to `cwd`,
 * custom directory/id/description, offline embedded fallback, and local
 * directory/tarball template sources.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../../../src/plugins/cli/cli";
import { computeTemplateDigest } from "../../../../src/plugins/cli/template-source";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_ROOT = resolve(HERE, "../../../..");
const TEMPLATE_ROOT = resolve(INTEGRATIONS_ROOT, "templates/plugin/v2");
const TEMPLATE_DIGEST = computeTemplateDigest(TEMPLATE_ROOT);

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "create-decaf-plugin-cli-"));
  dirs.push(dir);
  return dir;
}

function io(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (message: string) => out.push(message),
      err: (message: string) => err.push(message),
      cwd,
      embeddedTemplateRoot: TEMPLATE_ROOT,
    },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runCli argument handling", () => {
  it("prints help and exits 0 for --help", async () => {
    const capture = io(tempDir());
    const code = await runCli(["--help"], capture.io);

    expect(code).toBe(0);
    expect(capture.out.join("\n")).toContain("Usage:");
    expect(capture.err).toEqual([]);
  });

  it("prints help and exits 1 when no name is supplied", async () => {
    const capture = io(tempDir());
    const code = await runCli([], capture.io);

    expect(code).toBe(1);
    expect(capture.out.join("\n")).toContain("Usage:");
  });

  it("rejects an unknown option", async () => {
    const capture = io(tempDir());
    const code = await runCli(["notes", "--nope"], capture.io);

    expect(code).toBe(1);
    expect(capture.err.join("\n")).toContain("Unknown option: --nope");
  });
});

describe("runCli dry run", () => {
  it("plans 21 files without writing them", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(["--dry-run", "--offline", "notes"], capture.io);

    expect(code).toBe(0);
    expect(capture.out[0]).toContain("Would create 21 files");
    expect(capture.out).toEqual(
      expect.arrayContaining([expect.stringContaining("  package.json")])
    );
    expect(capture.out.join("\n")).toContain("(embedded)");
    expect(existsSync(join(cwd, "notes"))).toBe(false);
  });
});

describe("runCli writes", () => {
  it("writes the scaffold relative to cwd and reports identity", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(
      ["--offline", "--description", "Notes plugin", "notes"],
      capture.io
    );

    expect(code).toBe(0);
    expect(capture.err).toEqual([]);
    expect(capture.out.join("\n")).toContain("Created 21 files");
    expect(capture.out.join("\n")).toContain("Plugin id: notes");
    expect(existsSync(join(cwd, "notes", "package.json"))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(cwd, "notes", "package.json"), "utf8")
    );
    expect(manifest.decaf.harness.plugin.id).toBe("notes");
    expect(manifest.description).toBe("Notes plugin");
  });

  it("supports a custom target directory", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(["--offline", "-d", "packages/notes", "notes"], capture.io);

    expect(code).toBe(0);
    expect(existsSync(join(cwd, "packages/notes/package.json"))).toBe(true);
  });

  it("supports an explicit plugin id", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(["--offline", "--id", "custom-id", "notes"], capture.io);

    expect(code).toBe(0);
    expect(capture.out.join("\n")).toContain("Plugin id: custom-id");
    const manifest = JSON.parse(
      readFileSync(join(cwd, "notes", "package.json"), "utf8")
    );
    expect(manifest.decaf.harness.plugin.id).toBe("custom-id");
  });

  it("records the embedded fallback when run offline", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(["--offline", "notes"], capture.io);

    expect(code).toBe(0);
    const metadata = JSON.parse(
      readFileSync(join(cwd, "notes", ".decaf-scaffold.json"), "utf8")
    );
    expect(metadata.fallback).toBe(true);
    expect(metadata.template.ref).toBe("v2.0.0");
    expect(capture.out.join("\n")).toContain("(embedded)");
  });

  it("requires --template-integrity for an uncached custom template ref offline", async () => {
    const cwd = tempDir();
    const cacheDir = tempDir();
    const capture = io(cwd);
    const code = await runCli(
      ["--offline", "--template-ref", "v9.9.9", "--cache-dir", cacheDir, "notes"],
      capture.io
    );

    expect(code).toBe(1);
    expect(capture.err.join("\n")).toContain("v9.9.9");
    expect(capture.err.join("\n")).toContain(
      "requires an explicit SHA-256 integrity digest"
    );
    expect(existsSync(join(cwd, "notes"))).toBe(false);
  });

  it("parses --template-integrity and reaches the offline not-cached path", async () => {
    const cwd = tempDir();
    const cacheDir = tempDir();
    const capture = io(cwd);
    const code = await runCli(
      [
        "--offline",
        "--template-ref",
        "v9.9.9",
        "--template-integrity",
        TEMPLATE_DIGEST,
        "--cache-dir",
        cacheDir,
        "notes",
      ],
      capture.io
    );

    expect(code).toBe(1);
    expect(capture.err.join("\n")).toContain("v9.9.9");
    expect(capture.err.join("\n")).toContain("not cached");
    expect(capture.err.join("\n")).not.toContain("explicit SHA-256");
    expect(existsSync(join(cwd, "notes"))).toBe(false);
  });
});

describe("runCli template sources", () => {
  it("accepts a local directory template source", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(["--template-source", TEMPLATE_ROOT, "notes"], capture.io);

    expect(code).toBe(0);
    expect(capture.out.join("\n")).toContain("Created 21 files");
    expect(capture.out.join("\n")).toContain("(local)");
    expect(existsSync(join(cwd, "notes", "package.json"))).toBe(true);
  });

  it("accepts a local .tar.gz template source", async () => {
    const cwd = tempDir();
    const cacheDir = tempDir();
    const tarball = join(tempDir(), "template.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", TEMPLATE_ROOT, "."]);

    const capture = io(cwd);
    const code = await runCli(
      ["--template-source", tarball, "--cache-dir", cacheDir, "notes"],
      capture.io
    );

    expect(code).toBe(0);
    expect(capture.out.join("\n")).toContain("Created 21 files");
    expect(capture.out.join("\n")).toContain("(local-tarball)");
    expect(existsSync(join(cwd, "notes", "package.json"))).toBe(true);
  });

  it("rejects a template source that does not exist", async () => {
    const cwd = tempDir();
    const capture = io(cwd);
    const code = await runCli(
      ["--template-source", join(cwd, "missing"), "notes"],
      capture.io
    );

    expect(code).toBe(1);
    expect(capture.err.join("\n")).toContain("does not exist");
  });
});
