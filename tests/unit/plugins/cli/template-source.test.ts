/**
 * @module integrations/tests/unit/plugins/cli/template-source.test
 * @summary Unit coverage for template resolution without network access:
 * local directory and tarball sources, digest verification, GitHub download +
 * cache reuse, offline cache hits and misses, loud failures for uncached custom
 * refs, embedded fallback, and byte-identical repeat renders.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GithubTemplateSource,
  LocalTarballTemplateSource,
  LocalTemplateSource,
  computeTemplateDigest,
  createTemplateSource,
  readTemplateManifest,
} from "../../../../src/plugins/cli/template-source";
import { planScaffold } from "../../../../src/plugins/cli/scaffold";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_ROOT = resolve(HERE, "../../../..");
const TEMPLATE_ROOT = resolve(INTEGRATIONS_ROOT, "templates/plugin/v2");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "template-source-"));
  dirs.push(dir);
  return dir;
}

function makeTarball(sourceDir: string, outFile: string): string {
  execFileSync("tar", ["-czf", outFile, "-C", sourceDir, "."]);
  return outFile;
}

function mockFetch(bytes: Buffer): { fetchImpl: typeof fetch; calls: () => number } {
  let count = 0;
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  const fetchImpl = (async () => {
    count += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => arrayBuffer,
    } as unknown as Response;
  }) as typeof fetch;
  return { fetchImpl, calls: () => count };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalTemplateSource", () => {
  it("verifies a matching integrity digest", async () => {
    const source = new LocalTemplateSource({
      root: TEMPLATE_ROOT,
      integrity: computeTemplateDigest(TEMPLATE_ROOT),
    });

    const resolution = await source.resolve();

    expect(resolution.origin).toBe("local");
    expect(resolution.fallback).toBe(false);
    expect(resolution.integrity.verified).toBe(true);
    expect(resolution.root).toBe(resolve(TEMPLATE_ROOT));
    expect(readTemplateManifest(resolution.root).pluginApiVersion).toBe(2);
  });

  it("throws when the expected digest does not match", async () => {
    const source = new LocalTemplateSource({
      root: TEMPLATE_ROOT,
      integrity: "deadbeef",
    });

    await expect(source.resolve()).rejects.toThrow(/integrity check failed/);
  });
});

describe("LocalTarballTemplateSource", () => {
  it("extracts a local tarball into cache and serves it offline afterward", async () => {
    const cacheRoot = tempDir();
    const tarball = makeTarball(TEMPLATE_ROOT, join(tempDir(), "template.tgz"));
    const source = new LocalTarballTemplateSource({ tarball, cacheRoot });

    const first = await source.resolve();
    expect(first.origin).toBe("local-tarball");
    expect(first.fallback).toBe(false);
    expect(existsSync(join(first.root, "template.json"))).toBe(true);

    const second = await source.resolve({ offline: true });
    expect(second.origin).toBe("local-tarball");
    expect(second.root).toBe(first.root);
  });
});

describe("GithubTemplateSource with an injected fetch", () => {
  function githubFixture() {
    const staging = tempDir();
    cpSync(TEMPLATE_ROOT, join(staging, "plugin", "v2"), { recursive: true });
    const tarball = makeTarball(staging, join(tempDir(), "github.tgz"));
    return readFileSync(tarball);
  }

  it("downloads once and reuses the cache on later runs", async () => {
    const bytes = githubFixture();
    const { fetchImpl, calls } = mockFetch(bytes);
    const config = {
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
      fetchImpl,
    };

    const first = await new GithubTemplateSource(config).resolve();
    expect(first.origin).toBe("network");
    expect(first.fallback).toBe(false);
    expect(existsSync(join(first.root, "template.json"))).toBe(true);
    expect(calls()).toBe(1);

    const second = await new GithubTemplateSource(config).resolve();
    expect(second.origin).toBe("cache");
    expect(second.root).toBe(first.root);
    expect(calls()).toBe(1);

    const offline = await new GithubTemplateSource(config).resolve({ offline: true });
    expect(offline.origin).toBe("cache");
    expect(calls()).toBe(1);
  });

  it("throws for an uncached custom ref when offline", async () => {
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v9.9.9",
      cacheRoot: tempDir(),
    });

    await expect(source.resolve({ offline: true })).rejects.toThrow(
      /acme\/templates@v9\.9\.9/
    );
    await expect(source.resolve({ offline: true })).rejects.toThrow(/not cached/);
  });
});

describe("createTemplateSource custom refs", () => {
  it("fails loudly naming the ref when a custom ref is not cached offline", async () => {
    const source = createTemplateSource({
      ref: "custom-ref",
      offline: true,
      cacheRoot: tempDir(),
    });

    await expect(source.resolve({ offline: true })).rejects.toThrow(
      /decaf-ts\/decaf-plugin-templates@custom-ref/
    );
    await expect(source.resolve({ offline: true })).rejects.toThrow(/not cached/);
  });

  it("fails loudly naming the ref and reason when the network fetch fails", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const source = createTemplateSource({
      ref: "custom-ref",
      cacheRoot: tempDir(),
      fetchImpl,
    });

    await expect(source.resolve()).rejects.toThrow(
      /decaf-ts\/decaf-plugin-templates@custom-ref/
    );
    await expect(source.resolve()).rejects.toThrow(/network down/);
  });
});

describe("embedded fallback", () => {
  it("uses the embedded template and records the fallback offline", async () => {
    const cacheRoot = tempDir();
    const source = createTemplateSource({
      offline: true,
      cacheRoot,
      embeddedRoot: TEMPLATE_ROOT,
    });

    const resolution = await source.resolve({ offline: true });

    expect(resolution.origin).toBe("embedded");
    expect(resolution.fallback).toBe(true);
    expect(resolution.reason).toMatch(/offline/);
    expect(resolution.integrity.verified).toBe(true);
  });

  it("records the fallback in scaffold metadata on a default offline run", async () => {
    const plan = await planScaffold({
      name: "notes",
      offline: true,
      cacheDir: tempDir(),
      embeddedTemplateRoot: TEMPLATE_ROOT,
    });
    const metadata = JSON.parse(plan.files[".decaf-scaffold.json"]);

    expect(metadata.fallback).toBe(true);
    expect(metadata.template.source).toBe(
      "github:decaf-ts/decaf-plugin-templates/plugin/v2"
    );
    expect(metadata.fallbackReason).toBeDefined();
  });
});

describe("repeatable rendering", () => {
  it("produces byte-identical files for the same ref and name", async () => {
    const first = await planScaffold({
      name: "repeatable",
      source: new LocalTemplateSource({ root: TEMPLATE_ROOT }),
    });
    const second = await planScaffold({
      name: "repeatable",
      source: new LocalTemplateSource({ root: TEMPLATE_ROOT }),
    });

    expect(first.files).toEqual(second.files);
  });
});
