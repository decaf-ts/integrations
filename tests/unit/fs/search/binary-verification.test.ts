import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, jest } from "@jest/globals";
import {
  RIPGREP_RELEASES,
  SearchBinaryMissingError,
  ensureRipgrepBinary,
  extractRipgrepFromTarGz,
  resolveRipgrepBinary,
  ripgrepCachePath,
  type RipgrepRelease,
} from "../../../../src/fs/search";
import { makeTempDir, removeFixture } from "./fixture";

const ARCHIVE_BINARY_PATH = "ripgrep-15.2.0-x86_64-unknown-linux-musl/rg";

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function tarEntry(
  name: string,
  content: Buffer,
  mutate?: (header: Buffer) => void
): Buffer {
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
  mutate?.(header);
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

async function withTempEnv(
  run: (paths: { root: string; cacheDir: string }) => Promise<void>
): Promise<void> {
  const root = await makeTempDir("rg-verify-root-");
  const cacheDir = await makeTempDir("rg-verify-cache-");
  try {
    await run({ root, cacheDir });
  } finally {
    await removeFixture(root);
    await removeFixture(cacheDir);
  }
}

describe("ripgrep cached/packaged executable verification (M2)", () => {
  it("rejects a tampered executable at the pinned platform cache path", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "x64",
        env: {},
      });
      executableStub(cached, "#!/bin/sh\necho tampered\n");

      let caught: unknown;
      try {
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SearchBinaryMissingError);
      expect((caught as Error).message).toMatch(
        /failed SHA-256 verification/
      );
    });
  });

  it("accepts a cached executable whose SHA-256 matches the pinned release", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const content = "#!/bin/sh\necho pinned rg\n";
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "x64",
        env: {},
      });
      executableStub(cached, content);

      await withRelease({ binarySha256: sha256(Buffer.from(content)) }, () => {
        expect(
          resolveRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
          })
        ).toBe(cached);
      });
    });
  });

  it("replaces a tampered cached binary with a verified download when downloads are enabled", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "x64",
        env: {},
      });
      executableStub(cached, "#!/bin/sh\necho tampered\n");
      const verified = Buffer.from("#!/bin/sh\necho verified rg\n", "utf8");
      const archive = makeArchive([
        { name: ARCHIVE_BINARY_PATH, content: verified },
      ]);
      const readArchive = jest.fn(async () => archive);

      await withRelease(
        {
          archiveSha256: sha256(archive),
          binarySha256: sha256(verified),
        },
        async () => {
          const result = await ensureRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
            readArchive,
          });
          expect(result).toBe(cached);
          expect(readArchive).toHaveBeenCalledTimes(1);
          expect(readFileSync(cached)).toEqual(verified);
          expect(
            resolveRipgrepBinary({
              cwd: root,
              cacheDir,
              platform: "linux",
              arch: "x64",
              env: {},
            })
          ).toBe(cached);
        }
      );
    });
  });

  it("does not return a tampered packaged candidate", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const packaged = join(
        root,
        "src",
        "assets",
        "ripgrep",
        "linux-x64",
        "rg"
      );
      executableStub(packaged, "#!/bin/sh\necho tampered packaged\n");

      let caught: unknown;
      try {
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SearchBinaryMissingError);
      expect((caught as Error).message).toMatch(/no packaged or cached/);
    });
  });

  it("accepts a packaged candidate that matches the pinned release hash", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const content = "#!/bin/sh\necho pinned packaged\n";
      const packaged = join(
        root,
        "src",
        "assets",
        "ripgrep",
        "linux-x64",
        "rg"
      );
      executableStub(packaged, content);

      await withRelease({ binarySha256: sha256(Buffer.from(content)) }, () => {
        expect(
          resolveRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
          })
        ).toBe(packaged);
      });
    });
  });

  it("still accepts a cached executable for an unpinned platform", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const cached = ripgrepCachePath({
        cacheDir,
        platform: "linux",
        arch: "arm64",
        env: {},
      });
      executableStub(cached, "#!/bin/sh\necho unpinned arm64\n");

      expect(
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "arm64",
          env: {},
        })
      ).toBe(cached);
    });
  });

  it("keeps explicit override binaries trusted without hashing", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const override = executableStub(
        join(root, "explicit-rg"),
        "#!/bin/sh\necho override with arbitrary content\n"
      );

      expect(
        resolveRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: { DECAF_RIPGREP_BINARY: override },
        })
      ).toBe(resolve(override));
    });
  });

  it("rejects an invalid expected binary digest", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const verified = Buffer.from("#!/bin/sh\necho verified rg\n", "utf8");
      const archive = makeArchive([
        { name: ARCHIVE_BINARY_PATH, content: verified },
      ]);
      const readArchive = jest.fn(async () => archive);

      await withRelease(
        { archiveSha256: sha256(archive), binarySha256: "not-a-digest" },
        async () => {
          await expect(
            ensureRipgrepBinary({
              cwd: root,
              cacheDir,
              platform: "linux",
              arch: "x64",
              env: {},
              readArchive,
            })
          ).rejects.toThrow(/invalid expected SHA-256/);
        }
      );
    });
  });
});

describe("ripgrep archive extraction hardening (L2/L3)", () => {
  it("rejects gzip output that exceeds the 64 MiB decompression cap", () => {
    const oversized = Buffer.alloc(64 * 1024 * 1024 + 1, 0);
    expect(() =>
      extractRipgrepFromTarGz(gzipSync(oversized), ARCHIVE_BINARY_PATH)
    ).toThrow(/invalid gzip data/);
  }, 30000);

  it("rejects a tar entry with an invalid header checksum", () => {
    const binary = Buffer.from("#!/bin/sh\necho rg\n", "utf8");
    const entry = tarEntry(ARCHIVE_BINARY_PATH, binary);
    entry.write("000000\0 ", 148, "ascii");
    const archive = gzipSync(Buffer.concat([entry, Buffer.alloc(1024, 0)]));

    expect(() =>
      extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)
    ).toThrow(/malformed tar entry header checksum/);
  });

  it("rejects a tar entry with a malformed octal size", () => {
    const binary = Buffer.from("#!/bin/sh\necho rg\n", "utf8");
    const entry = tarEntry(ARCHIVE_BINARY_PATH, binary, (header) => {
      header.write("0000000000z\0", 124, "ascii");
    });
    const archive = gzipSync(Buffer.concat([entry, Buffer.alloc(1024, 0)]));

    expect(() =>
      extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)
    ).toThrow(/malformed tar entry size/);
  });

  it("does not accept a prefixed non-exact entry path", () => {
    const binary = Buffer.from("#!/bin/sh\necho other rg\n", "utf8");
    const archive = makeArchive([
      { name: `other/${ARCHIVE_BINARY_PATH}`, content: binary },
    ]);

    expect(() =>
      extractRipgrepFromTarGz(archive, ARCHIVE_BINARY_PATH)
    ).toThrow(
      /entry "ripgrep-15\.2\.0-x86_64-unknown-linux-musl\/rg" was not found/
    );
  });
});
