import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, jest } from "@jest/globals";
import {
  RIPGREP_RELEASES,
  RIPGREP_VERSION,
  SearchBinaryMissingError,
  SearchInvalidPatternError,
  SearchValidationError,
  createRipgrepSearch,
  ensureRipgrepBinary,
  extractRipgrepFromTarGz,
  resolveRipgrepBinary,
  ripgrepCachePath,
  type RipgrepRelease,
} from "../../../../src/fs/search";
import { installTestRipgrepBinary } from "./binary.fixture";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

const ARCHIVE_BINARY_PATH =
  "ripgrep-15.2.0-x86_64-unknown-linux-musl/rg";

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000755\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(
    `${content.length.toString(8).padStart(11, "0")}\0`,
    124,
    "ascii"
  );
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
  content.copy(padded);
  return Buffer.concat([header, padded]);
}

function makeArchive(
  entries: Array<{ name: string; content: Buffer | string }>
): Buffer {
  const blocks = entries.map((entry) =>
    tarEntry(
      entry.name,
      Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, "utf8")
    )
  );
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024, 0)]));
}

async function withRelease(
  patch: Partial<RipgrepRelease>,
  run: () => Promise<void> | void
): Promise<void> {
  const registry = RIPGREP_RELEASES as unknown as Record<string, RipgrepRelease>;
  const original = registry["linux-x64"];
  registry["linux-x64"] = { ...original, ...patch };
  try {
    await run();
  } finally {
    registry["linux-x64"] = original;
  }
}

function executableStub(path: string, content = "#!/bin/sh\nexit 0\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe("ripgrep release metadata and cache paths", () => {
  it("pins ripgrep 15.2.0 with verified linux-x64 checksums", () => {
    expect(RIPGREP_VERSION).toBe("15.2.0");
    expect(RIPGREP_RELEASES["linux-x64"]).toEqual({
      platform: "linux",
      arch: "x64",
      archiveUrl:
        "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz",
      archiveSha256:
        "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
      archiveBinaryPath: ARCHIVE_BINARY_PATH,
      binarySha256:
        "e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849",
    });
  });

  it("resolves the cache path from explicit cacheDir, env overrides and platform", () => {
    const explicit = join("/tmp", "explicit-cache");
    expect(
      ripgrepCachePath({
        cacheDir: explicit,
        platform: "linux",
        arch: "x64",
        env: { DECAF_RIPGREP_CACHE_DIR: "/tmp/env-cache" },
      })
    ).toBe(
      join(explicit, "decaf-ts", "ripgrep", "15.2.0", "linux-x64", "rg")
    );

    expect(
      ripgrepCachePath({
        platform: "linux",
        arch: "x64",
        env: { DECAF_RIPGREP_CACHE_DIR: "/tmp/env-cache" },
      })
    ).toBe(
      join(resolve("/tmp/env-cache"), "decaf-ts", "ripgrep", "15.2.0", "linux-x64", "rg")
    );

    expect(
      ripgrepCachePath({
        platform: "win32",
        arch: "x64",
        env: { XDG_CACHE_HOME: "/tmp/xdg-cache" },
      })
    ).toBe(
      join(resolve("/tmp/xdg-cache"), "decaf-ts", "ripgrep", "15.2.0", "win32-x64", "rg.exe")
    );

    expect(
      ripgrepCachePath({ platform: "linux", arch: "x64", env: {} })
    ).toBe(
      join(homedir(), ".cache", "decaf-ts", "ripgrep", "15.2.0", "linux-x64", "rg")
    );
  });
});

describe("resolveRipgrepBinary overrides and cache lookup", () => {
  let root: string;

  beforeAll(async () => {
    root = await makeTempDir("rg-resolve-");
    await writeFixture(root, { "a.ts": "needle\n" });
  });

  afterAll(async () => {
    if (root) await removeFixture(root);
  });

  it("prefers explicit binaryPath, then DECAF_RIPGREP_BINARY, then HARNESS_RIPGREP_BINARY", async () => {
    const dir = await makeTempDir("rg-overrides-");
    try {
      const explicit = executableStub(join(dir, "explicit-rg"));
      const decaf = executableStub(join(dir, "decaf-rg"));
      const harness = executableStub(join(dir, "harness-rg"));

      expect(
        resolveRipgrepBinary({
          platform: "linux",
          arch: "x64",
          env: {
            DECAF_RIPGREP_BINARY: decaf,
            HARNESS_RIPGREP_BINARY: harness,
          },
          binaryPath: explicit,
        })
      ).toBe(resolve(explicit));

      expect(
        resolveRipgrepBinary({
          platform: "linux",
          arch: "x64",
          env: {
            DECAF_RIPGREP_BINARY: decaf,
            HARNESS_RIPGREP_BINARY: harness,
          },
        })
      ).toBe(resolve(decaf));

      expect(
        resolveRipgrepBinary({
          platform: "linux",
          arch: "x64",
          env: { HARNESS_RIPGREP_BINARY: harness },
        })
      ).toBe(resolve(harness));
    } finally {
      await removeFixture(dir);
    }
  });

  it("fails closed when a configured override does not exist", () => {
    let caught: unknown;
    try {
      resolveRipgrepBinary({
        platform: "linux",
        arch: "x64",
        env: { DECAF_RIPGREP_BINARY: "/nonexistent/decaf-rg" },
      });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearchBinaryMissingError);
    expect((caught as SearchBinaryMissingError).searchCode).toBe(
      "SEARCH_BINARY_MISSING"
    );
  });

  it("resolves an executable file cached under the platform cache directory", async () => {
    const cacheDir = await makeTempDir("rg-cache-hit-");
    try {
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "arm64",
        env: {},
      });
      executableStub(cached, "#!/bin/sh\nexit 0\n");

      expect(
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "arm64",
          env: {},
        })
      ).toBe(cached);
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("ignores a non-executable cache file and fails closed instead of using host rg", async () => {
    const cacheDir = await makeTempDir("rg-cache-nonexec-");
    try {
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "arm64",
        env: {},
      });
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, "not executable", { mode: 0o644 });

      expect(() =>
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "arm64",
          env: {},
        })
      ).toThrow(SearchBinaryMissingError);
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("fails closed when no packaged or cached binary exists and never returns /usr/bin/rg", async () => {
    const cacheDir = await makeTempDir("rg-missing-");
    try {
      let caught: unknown;
      try {
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "arm64",
          env: {},
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SearchBinaryMissingError);
      expect((caught as SearchBinaryMissingError).message).not.toContain(
        "/usr/bin/rg"
      );
    } finally {
      await removeFixture(cacheDir);
    }
  });
});

describe("ensureRipgrepBinary fail-closed download semantics", () => {
  let root: string;

  beforeAll(async () => {
    root = await makeTempDir("rg-ensure-");
    await writeFixture(root, { "a.ts": "needle\n" });
  });

  afterAll(async () => {
    if (root) await removeFixture(root);
  });

  it("fails closed for an unsupported platform with a registered-release error", async () => {
    let caught: unknown;
    try {
      await ensureRipgrepBinary({
        cwd: root,
        platform: "sunos",
        arch: "sparc",
        env: {},
      });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearchBinaryMissingError);
    expect((caught as SearchBinaryMissingError).message).toContain(
      'no verified ripgrep 15.2.0 release is registered for "sunos-sparc"'
    );
  });

  it("fails closed without downloading when DECAF_RIPGREP_DOWNLOAD=0", async () => {
    const cacheDir = await makeTempDir("rg-download-disabled-");
    try {
      const readArchive = jest.fn(async () =>
        makeArchive([{ name: ARCHIVE_BINARY_PATH, content: "binary" }])
      );
      await expect(
        ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: { DECAF_RIPGREP_DOWNLOAD: "0" },
          readArchive,
        })
      ).rejects.toBeInstanceOf(SearchBinaryMissingError);
      expect(readArchive).not.toHaveBeenCalled();
      expect(
        existsSync(ripgrepCachePath({ cacheDir, platform: "linux", arch: "x64", env: {} }))
      ).toBe(false);
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("fails closed without downloading when download:false is passed", async () => {
    const cacheDir = await makeTempDir("rg-download-false-");
    try {
      const readArchive = jest.fn(async () =>
        makeArchive([{ name: ARCHIVE_BINARY_PATH, content: "binary" }])
      );
      await expect(
        ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          download: false,
          readArchive,
        })
      ).rejects.toBeInstanceOf(SearchBinaryMissingError);
      expect(readArchive).not.toHaveBeenCalled();
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("fails closed on an archive checksum mismatch and writes nothing to cache", async () => {
    const cacheDir = await makeTempDir("rg-archive-mismatch-");
    try {
      const valid = makeArchive([
        { name: ARCHIVE_BINARY_PATH, content: "binary" },
      ]);
      const tampered = Buffer.concat([valid, Buffer.from([0x00])]);
      const readArchive = jest.fn(async () => tampered);

      await expect(
        ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          readArchive,
        })
      ).rejects.toThrow(/ripgrep release archive: SHA-256 mismatch/);

      expect(readArchive).toHaveBeenCalledTimes(1);
      expect(
        existsSync(ripgrepCachePath({ cacheDir, platform: "linux", arch: "x64", env: {} }))
      ).toBe(false);
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("wraps download failures as SearchBinaryMissingError", async () => {
    const cacheDir = await makeTempDir("rg-download-error-");
    try {
      const readArchive = jest.fn(async () => {
        throw new Error("network unreachable");
      });
      await expect(
        ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          readArchive,
        })
      ).rejects.toThrow(/network unreachable/);
      expect(
        existsSync(ripgrepCachePath({ cacheDir, platform: "linux", arch: "x64", env: {} }))
      ).toBe(false);
    } finally {
      await removeFixture(cacheDir);
    }
  });

  it("rejects an archive whose executable checksum does not match the pinned binary", async () => {
    const cacheDir = await makeTempDir("rg-binary-mismatch-");
    try {
      const archive = makeArchive([
        {
          name: ARCHIVE_BINARY_PATH,
          content: "#!/bin/sh\necho tampered\n",
        },
      ]);
      const readArchive = jest.fn(async () => archive);

      await withRelease({ archiveSha256: sha256(archive) }, async () => {
        await expect(
          ensureRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
            readArchive,
          })
        ).rejects.toThrow(/ripgrep executable: SHA-256 mismatch/);
      });

      expect(
        existsSync(ripgrepCachePath({ cacheDir, platform: "linux", arch: "x64", env: {} }))
      ).toBe(false);
    } finally {
      await removeFixture(cacheDir);
    }
  });
});

describe("extractRipgrepFromTarGz", () => {
  it("extracts the matching regular-file entry from the archive", () => {
    const binary = Buffer.from("#!/bin/sh\necho rg\n", "utf8");
    const archive = makeArchive([
      { name: "ripgrep-15.2.0-x86_64-unknown-linux-musl/README.md", content: "readme" },
      { name: ARCHIVE_BINARY_PATH, content: binary },
    ]);

    expect(extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)).toEqual(
      binary
    );
  });

  it("matches the binary entry when the archive prefixes it with ./", () => {
    const binary = Buffer.from("binary-with-dot-prefix", "utf8");
    const archive = makeArchive([
      { name: `./${ARCHIVE_BINARY_PATH}`, content: binary },
    ]);

    expect(extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)).toEqual(
      binary
    );
  });

  it("rejects invalid gzip data", () => {
    expect(() =>
      extractRipgrepFromTarGz(Buffer.from("definitely not gzip"), ARCHIVE_BINARY_PATH)
    ).toThrow(/invalid gzip data/);
  });

  it("rejects an archive that does not contain the expected entry", () => {
    const archive = makeArchive([
      { name: "ripgrep-15.2.0-x86_64-unknown-linux-musl/README.md", content: "readme" },
    ]);
    expect(() =>
      extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)
    ).toThrow(/entry "ripgrep-15.2.0-x86_64-unknown-linux-musl\/rg" was not found/);
  });

  it("rejects a truncated archive entry", () => {
    const header = tarEntry(ARCHIVE_BINARY_PATH, Buffer.alloc(0));
    header.write(
      `${(100).toString(8).padStart(11, "0")}\0`,
      124,
      "ascii"
    );
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    expect(() =>
      extractRipgrepFromTarGz(gzipSync(header), ARCHIVE_BINARY_PATH)
    ).toThrow(/truncated tar entry/);
  });
});

describe("ensureRipgrepBinary deterministic verified pipeline", () => {
  let root: string;

  beforeAll(async () => {
    root = await makeTempDir("rg-pipeline-");
    await writeFixture(root, { "a.ts": "needle\n" });
  });

  afterAll(async () => {
    if (root) await removeFixture(root);
  });

  it("verifies, extracts and atomically caches a matching release, then serves it from cache", async () => {
    const cacheDir = await makeTempDir("rg-pipeline-cache-");
    try {
      const binary = Buffer.from("#!/bin/sh\necho verified rg\n", "utf8");
      const archive = makeArchive([
        { name: "ripgrep-15.2.0-x86_64-unknown-linux-musl/COPYING", content: "license" },
        { name: ARCHIVE_BINARY_PATH, content: binary },
      ]);
      const readArchive = jest.fn(async () => archive);

      const offlineReadArchive = jest.fn(async () => {
        throw new Error("cache hit must not download");
      });
      let target = "";
      await withRelease(
        {
          archiveSha256: sha256(archive),
          binarySha256: sha256(binary),
        },
        async () => {
          target = await ensureRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
            readArchive,
          });

          const expectedPath = ripgrepCachePath({
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
          });
          expect(target).toBe(expectedPath);
          expect(readArchive).toHaveBeenCalledTimes(1);
          expect(readFileSync(target)).toEqual(binary);
          expect(statSync(target).isFile()).toBe(true);
          expect(statSync(target).mode & 0o111).not.toBe(0);
          expect(
            readdirSync(dirname(target)).filter((name) => name.endsWith(".tmp"))
          ).toEqual([]);

          const cached = await ensureRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
            readArchive: offlineReadArchive,
          });
          expect(cached).toBe(expectedPath);
          expect(offlineReadArchive).not.toHaveBeenCalled();
        }
      );
    } finally {
      await removeFixture(cacheDir);
    }
  });
});

describe("packaged ripgrep binary resolution and search argument validation", () => {
  let root: string;
  let restoreBinary: () => void;

  beforeAll(async () => {
    root = await makeTempDir("rg-binary-");
    await writeFixture(root, { "a.ts": "needle\n" });
    restoreBinary = installTestRipgrepBinary();
  });

  afterAll(async () => {
    if (restoreBinary) restoreBinary();
    if (root) await removeFixture(root);
  });

  it("uses the configured override binary for searches instead of host fallback or download", () => {
    const binary = resolveRipgrepBinary({ cwd: root });
    expect(binary).toBe(resolve(process.env.DECAF_RIPGREP_BINARY as string));
  });

  it("rejects empty patterns, blank paths and invalid include globs", async () => {
    const search = createRipgrepSearch({ cwd: root });

    await expect(search.glob({ pattern: "" })).rejects.toBeInstanceOf(
      SearchValidationError
    );
    await expect(
      search.grep({ pattern: "needle", path: "   " })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "   " })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "!*.ts" })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "*.ts,*.js" })
    ).rejects.toBeInstanceOf(SearchValidationError);
  });

  it("classifies a malformed glob as SearchInvalidPatternError", async () => {
    const search = createRipgrepSearch({ cwd: root });
    await expect(search.glob({ pattern: "[" })).rejects.toBeInstanceOf(
      SearchInvalidPatternError
    );
  });

  it("fails closed with SearchBinaryMissingError when no binary exists and downloads are disabled", async () => {
    const cacheDir = await makeTempDir("rg-search-missing-");
    const previous = {
      binary: process.env.DECAF_RIPGREP_BINARY,
      harness: process.env.HARNESS_RIPGREP_BINARY,
      cache: process.env.DECAF_RIPGREP_CACHE_DIR,
      download: process.env.DECAF_RIPGREP_DOWNLOAD,
    };
    try {
      delete process.env.DECAF_RIPGREP_BINARY;
      delete process.env.HARNESS_RIPGREP_BINARY;
      process.env.DECAF_RIPGREP_CACHE_DIR = cacheDir;
      process.env.DECAF_RIPGREP_DOWNLOAD = "0";

      const search = createRipgrepSearch({ cwd: root });
      await expect(
        search.grep({ pattern: "needle" })
      ).rejects.toBeInstanceOf(SearchBinaryMissingError);
    } finally {
      if (previous.binary === undefined) delete process.env.DECAF_RIPGREP_BINARY;
      else process.env.DECAF_RIPGREP_BINARY = previous.binary;
      if (previous.harness === undefined) delete process.env.HARNESS_RIPGREP_BINARY;
      else process.env.HARNESS_RIPGREP_BINARY = previous.harness;
      if (previous.cache === undefined) delete process.env.DECAF_RIPGREP_CACHE_DIR;
      else process.env.DECAF_RIPGREP_CACHE_DIR = previous.cache;
      if (previous.download === undefined) delete process.env.DECAF_RIPGREP_DOWNLOAD;
      else process.env.DECAF_RIPGREP_DOWNLOAD = previous.download;
      await removeFixture(cacheDir);
    }
  });
});
