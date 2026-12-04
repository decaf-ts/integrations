/**
 * @module integrations/tests/unit/plugins/cli/template-source.test
 * @summary Unit coverage for template resolution without network access:
 * local directory and tarball sources, digest verification, GitHub download +
 * cache reuse, offline cache hits and misses, loud failures for uncached custom
 * refs, embedded fallback, and byte-identical repeat renders. Also covers the
 * SAA-2333 hardening: cache-segment/repo containment (L1), explicit-integrity
 * for custom refs and install-path-anchored default verification (L4), and the
 * download/uncompressed size caps (L5).
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PluginError } from "@decaf-ts/ui-decorators/plugin";
import {
  GithubTemplateSource,
  LocalTarballTemplateSource,
  LocalTemplateSource,
  computeTemplateDigest,
  createTemplateSource,
  extractTarGz,
  readTemplateManifest,
} from "../../../../src/plugins/cli/template-source";
import { planScaffold } from "../../../../src/plugins/cli/scaffold";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_ROOT = resolve(HERE, "../../../..");
const TEMPLATE_ROOT = resolve(INTEGRATIONS_ROOT, "templates/plugin/v2");
const TEMPLATE_DIGEST = computeTemplateDigest(TEMPLATE_ROOT);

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

function mockFetch(
  bytes: Buffer,
  options: { contentLength?: number; headers?: Record<string, string> } = {}
): { fetchImpl: typeof fetch; calls: () => number } {
  let count = 0;
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  const headers = new Map<string, string>();
  if (options.contentLength !== undefined) {
    headers.set("content-length", String(options.contentLength));
  }
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    headers.set(key.toLowerCase(), value);
  }
  const fetchImpl = (async () => {
    count += 1;
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => headers.get(name.toLowerCase()) ?? null,
      },
      arrayBuffer: async () => arrayBuffer,
    } as unknown as Response;
  }) as typeof fetch;
  return { fetchImpl, calls: () => count };
}

function githubFixture(): Buffer {
  const staging = tempDir();
  cpSync(TEMPLATE_ROOT, join(staging, "plugin", "v2"), { recursive: true });
  const tarball = makeTarball(staging, join(tempDir(), "github.tgz"));
  return readFileSync(tarball);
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
  it("downloads once and reuses the cache on later runs", async () => {
    const bytes = githubFixture();
    const { fetchImpl, calls } = mockFetch(bytes);
    const config = {
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
      fetchImpl,
      integrity: TEMPLATE_DIGEST,
    };

    const first = await new GithubTemplateSource(config).resolve();
    expect(first.origin).toBe("network");
    expect(first.fallback).toBe(false);
    expect(first.integrity.verified).toBe(true);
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

  it("rejects an uncached custom ref offline when integrity is supplied", async () => {
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v9.9.9",
      cacheRoot: tempDir(),
      integrity: TEMPLATE_DIGEST,
    });

    await expect(source.resolve({ offline: true })).rejects.toThrow(
      /acme\/templates@v9\.9\.9/
    );
    await expect(source.resolve({ offline: true })).rejects.toThrow(/not cached/);
  });

  it("requires explicit integrity for an uncached custom ref before going offline", async () => {
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v9.9.9",
      cacheRoot: tempDir(),
    });

    await expect(source.resolve({ offline: true })).rejects.toThrow(
      /requires an explicit SHA-256 integrity digest/
    );
  });
});

describe("createTemplateSource custom refs", () => {
  it("fails loudly naming the ref when a custom ref is not cached offline", async () => {
    const source = createTemplateSource({
      ref: "custom-ref",
      offline: true,
      cacheRoot: tempDir(),
      integrity: TEMPLATE_DIGEST,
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
      integrity: TEMPLATE_DIGEST,
    });

    await expect(source.resolve()).rejects.toThrow(
      /decaf-ts\/decaf-plugin-templates@custom-ref/
    );
    await expect(source.resolve()).rejects.toThrow(/network down/);
  });
});

describe("L1 cache segment and repo containment", () => {
  it("rejects an unsafe repo before any fetch or cache write, leaving outside sentinels intact", () => {
    const parent = tempDir();
    const cacheRoot = join(parent, "cache");
    const sentinelDir = join(parent, "victim");
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(join(sentinelDir, "keep.txt"), "keep");
    const { fetchImpl, calls } = mockFetch(Buffer.from("unused"));

    expect(
      () =>
        new GithubTemplateSource({
          repo: "a/../../victim",
          path: "plugin/v2",
          ref: "v1.2.3",
          cacheRoot,
          fetchImpl,
        })
    ).toThrow(PluginError);
    expect(calls()).toBe(0);
    expect(existsSync(join(sentinelDir, "keep.txt"))).toBe(true);
    expect(readdirSync(sentinelDir)).toEqual(["keep.txt"]);
    expect(existsSync(cacheRoot)).toBe(false);
  });

  it.each([
    "a/../../victim",
    "../victim",
    "owner/..",
    "owner/.hidden",
    "owner/bad name",
    "owneronly",
    "owner/repo/extra",
  ])("rejects unsafe repo %s", (repo) => {
    const { fetchImpl } = mockFetch(Buffer.from("unused"));
    expect(
      () =>
        new GithubTemplateSource({
          repo,
          path: "plugin/v2",
          cacheRoot: tempDir(),
          fetchImpl,
        })
    ).toThrow(PluginError);
  });

  it("rejects a traversal ref before it can resolve outside the cache root", async () => {
    const parent = tempDir();
    const cacheRoot = join(parent, "cache-root");
    const sentinelDir = join(parent, "victim");
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(join(sentinelDir, "keep.txt"), "keep");
    const tarball = makeTarball(TEMPLATE_ROOT, join(tempDir(), "template.tgz"));

    const source = new LocalTarballTemplateSource({
      tarball,
      cacheRoot,
      ref: "..",
    });

    await expect(source.resolve()).rejects.toThrow(
      /Invalid template cache segment/
    );
    expect(existsSync(join(sentinelDir, "keep.txt"))).toBe(true);
    expect(readdirSync(sentinelDir)).toEqual(["keep.txt"]);
  });
});

describe("L4 explicit integrity for custom refs", () => {
  it("rejects a non-default ref without integrity over the network before fetching", async () => {
    const { fetchImpl, calls } = mockFetch(githubFixture());
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
      fetchImpl,
    });

    await expect(source.resolve()).rejects.toThrow(
      /requires an explicit SHA-256 integrity digest/
    );
    expect(calls()).toBe(0);
  });

  it("rejects a non-default ref without integrity offline", async () => {
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
    });

    await expect(source.resolve({ offline: true })).rejects.toThrow(
      /requires an explicit SHA-256 integrity digest/
    );
  });

  it("accepts a non-default ref with correct integrity and verifies the tree", async () => {
    const { fetchImpl } = mockFetch(githubFixture());
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
      fetchImpl,
      integrity: TEMPLATE_DIGEST,
    });

    const resolution = await source.resolve();

    expect(resolution.origin).toBe("network");
    expect(resolution.fallback).toBe(false);
    expect(resolution.integrity.verified).toBe(true);
    expect(resolution.integrity.digest).toBe(TEMPLATE_DIGEST);
  });

  it("treats a mismatched integrity as a hard error with no embedded fallback", async () => {
    const { fetchImpl } = mockFetch(githubFixture());
    const source = new GithubTemplateSource({
      repo: "acme/templates",
      path: "plugin/v2",
      ref: "v1.2.3",
      cacheRoot: tempDir(),
      fetchImpl,
      embeddedRoot: TEMPLATE_ROOT,
      integrity: "deadbeef",
    });

    await expect(source.resolve()).rejects.toThrow(/integrity check failed/);
  });

  it("anchors default-ref verification to the supplied embeddedRoot, not a cwd decoy", async () => {
    const workdir = tempDir();
    const decoyRoot = join(workdir, "templates", "plugin", "v2");
    mkdirSync(decoyRoot, { recursive: true });
    writeFileSync(join(decoyRoot, "template.json"), "{}");
    // The decoy carries a manifest whose embedded:v2 digest matches its own
    // tree, so only the explicit-root anchor can keep it from being trusted.
    const decoyDigest = computeTemplateDigest(decoyRoot);
    writeFileSync(
      join(decoyRoot, "integrity.json"),
      JSON.stringify({
        algorithm: "sha256",
        templates: {
          "embedded:v2": decoyDigest,
          "decaf-ts/decaf-plugin-templates@v2.0.0": decoyDigest,
        },
      })
    );
    const originalCwd = process.cwd();
    process.chdir(workdir);
    try {
      // No embeddedRoot supplied: the cwd decoy is reachable as the embedded
      // fallback, but its matching embedded:v2 digest must not be trusted
      // because verification is not anchored to an explicit root.
      const unanchored = await new GithubTemplateSource({
        repo: "decaf-ts/decaf-plugin-templates",
        path: "plugin/v2",
        ref: "v2.0.0",
        cacheRoot: tempDir(),
      }).resolve({ offline: true });
      expect(unanchored.origin).toBe("embedded");
      expect(unanchored.root).toBe(decoyRoot);
      expect(unanchored.integrity.verified).toBe(false);
      expect(unanchored.integrity.digest).toBe(decoyDigest);

      // An explicitly supplied embeddedRoot is the anchor: its shipped manifest
      // is trusted and the cwd decoy is ignored entirely.
      const anchored = await new GithubTemplateSource({
        repo: "decaf-ts/decaf-plugin-templates",
        path: "plugin/v2",
        ref: "v2.0.0",
        cacheRoot: tempDir(),
        embeddedRoot: TEMPLATE_ROOT,
      }).resolve({ offline: true });
      expect(anchored.origin).toBe("embedded");
      expect(anchored.root).toBe(TEMPLATE_ROOT);
      expect(anchored.integrity.verified).toBe(true);
      expect(anchored.integrity.digest).toBe(TEMPLATE_DIGEST);
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("L5 download and decompression caps", () => {
  it("rejects a declared download over maxDownloadBytes with no embedded fallback", async () => {
    const bytes = githubFixture();
    const { fetchImpl } = mockFetch(bytes, { contentLength: bytes.byteLength });
    const source = new GithubTemplateSource({
      repo: "decaf-ts/decaf-plugin-templates",
      path: "plugin/v2",
      ref: "v2.0.0",
      cacheRoot: tempDir(),
      fetchImpl,
      embeddedRoot: TEMPLATE_ROOT,
      maxDownloadBytes: 100,
    });

    await expect(source.resolve()).rejects.toThrow(
      /download exceeds the 100-byte limit/i
    );
  });

  it("rejects an actual body over maxDownloadBytes with no embedded fallback", async () => {
    const { fetchImpl } = mockFetch(githubFixture());
    const source = new GithubTemplateSource({
      repo: "decaf-ts/decaf-plugin-templates",
      path: "plugin/v2",
      ref: "v2.0.0",
      cacheRoot: tempDir(),
      fetchImpl,
      embeddedRoot: TEMPLATE_ROOT,
      maxDownloadBytes: 100,
    });

    await expect(source.resolve()).rejects.toThrow(
      /download exceeds the 100-byte limit/i
    );
  });

  it("rejects an archive over maxUncompressedBytes with no embedded fallback", async () => {
    const { fetchImpl } = mockFetch(githubFixture());
    const source = new GithubTemplateSource({
      repo: "decaf-ts/decaf-plugin-templates",
      path: "plugin/v2",
      ref: "v2.0.0",
      cacheRoot: tempDir(),
      fetchImpl,
      embeddedRoot: TEMPLATE_ROOT,
      maxUncompressedBytes: 1024,
    });

    await expect(source.resolve()).rejects.toThrow(
      /uncompressed limit/i
    );
  });

  it("extractTarGz stops a gzip bomb at the uncompressed cap", () => {
    const bomb = gzipSync(Buffer.alloc(1024 * 1024, 0));
    expect(bomb.byteLength).toBeLessThan(4096);
    const destination = tempDir();

    expect(() => extractTarGz(bomb, destination, 1024)).toThrow(
      /uncompressed limit/i
    );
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
