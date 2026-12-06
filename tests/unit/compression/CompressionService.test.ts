/**
 * @module integrations/tests/unit/compression/CompressionService.test
 * @summary P4-03 unit coverage for the in-repo gzip/zip/tar/tgz
 * `CompressionService` (no external archive libraries).
 * @description Exercises every create/extract path, format detection, the
 * unsafe-entry guard, CRC/truncation failure mapping and empty-archive
 * handling.
 */
import { describe, it, expect } from "@jest/globals";

import {
  CompressionService,
  CompressionError,
  assertSafeArchiveName,
  crc32,
  type CompressionFormat,
} from "../../../src/compression";

function compressionReasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CompressionError);
    return (error as CompressionError).reason;
  }
  throw new Error("expected the call to throw a CompressionError");
}

describe("CompressionService round trips", () => {
  const service = new CompressionService();

  it.each<CompressionFormat>(["gzip", "zip", "tar", "tgz"])(
    "round-trips a single entry through %s",
    (format) => {
      const original = Buffer.from("P4-03 compression payload \u00e9\u00e8\u00ea");
      const archive = service.compress(original, format, "note.txt");
      expect(archive.byteLength).toBeGreaterThan(0);
      const entries = service.extract(archive, format);
      expect(entries).toHaveLength(1);
      expect(entries[0].data.equals(original)).toBe(true);
      if (format !== "gzip") expect(entries[0].name).toBe("note.txt");
    }
  );

  it("round-trips a multi-entry zip preserving names, order and contents", () => {
    const entries = service.compressEntries(
      [
        { name: "a.txt", data: "alpha" },
        { name: "nested/b.bin", data: Buffer.from([0, 1, 2, 3, 255]) },
        { name: "empty.txt", data: "" },
      ],
      "zip"
    );
    const extracted = service.extract(entries, "zip");
    expect(extracted.map((entry) => entry.name)).toEqual([
      "a.txt",
      "nested/b.bin",
      "empty.txt",
    ]);
    expect(extracted[0].data.toString("utf8")).toBe("alpha");
    expect([...extracted[1].data]).toEqual([0, 1, 2, 3, 255]);
    expect(extracted[2].data).toHaveLength(0);
  });

  it("gzip accepts exactly one entry and rejects a multi-entry compress", () => {
    expect(
      compressionReasonOf(() =>
        service.compressEntries(
          [
            { name: "a", data: "a" },
            { name: "b", data: "b" },
          ],
          "gzip"
        )
      )
    ).toBe("COMPRESSION_INPUT_INVALID");
  });

  it("computes the standard CRC32 of known bytes", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });
});

describe("CompressionService.detect", () => {
  const service = new CompressionService();

  it("detects zip, tar and gzip from magic bytes", () => {
    const zip = service.compress("zip", "zip", "a.txt");
    const tar = service.compress("tar", "tar", "a.txt");
    const gzip = service.compress("gzip", "gzip", "a.txt");
    expect(service.detect(zip)).toBe("zip");
    expect(service.detect(tar)).toBe("tar");
    expect(service.detect(gzip)).toBe("gzip");
  });

  it("distinguishes tgz from gzip by extension and by inner tar magic", () => {
    const tgz = service.compress("tgz", "tgz", "a.txt");
    expect(service.detect(tgz, "bundle.tgz")).toBe("tgz");
    expect(service.detect(tgz, "bundle.tar.gz")).toBe("tgz");
    expect(service.detect(tgz)).toBe("tgz");
    expect(service.detect(service.compress("gzip", "gzip", "a.txt"))).toBe(
      "gzip"
    );
  });

  it("falls back to the file extension and returns undefined for unknown data", () => {
    expect(service.detect(Buffer.from("not an archive"), "x.tar")).toBe("tar");
    expect(service.detect(Buffer.from("not an archive"), "x.zip")).toBe("zip");
    expect(service.detect(Buffer.from("not an archive"), "x.gz")).toBe("gzip");
    expect(service.detect(Buffer.from("not an archive"))).toBeUndefined();
  });
});

describe("CompressionService failure modes", () => {
  const service = new CompressionService();

  it("reports a zip CRC mismatch as COMPRESSION_ARCHIVE_INVALID", () => {
    const archive = service.compressEntries(
      [{ name: "payload.bin", data: Buffer.from("crc-protected-content") }],
      "zip"
    );
    const corrupted = Buffer.from(archive);
    const nameLength = corrupted.readUInt16LE(26);
    const payloadOffset = 30 + nameLength;
    corrupted[payloadOffset] = corrupted[payloadOffset] ^ 0xff;
    expect(() => service.extract(corrupted, "zip")).toThrow(CompressionError);
    expect(compressionReasonOf(() => service.extract(corrupted, "zip"))).toBe(
      "COMPRESSION_ARCHIVE_INVALID"
    );
  });

  it("reports a truncated tar payload as COMPRESSION_ARCHIVE_INVALID", () => {
    const archive = service.compressEntries(
      [{ name: "big.bin", data: Buffer.alloc(4096, 7) }],
      "tar"
    );
    const truncated = archive.subarray(0, 512 + 100);
    expect(compressionReasonOf(() => service.extract(truncated, "tar"))).toBe(
      "COMPRESSION_ARCHIVE_INVALID"
    );
  });

  it("reports a truncated zip central directory as COMPRESSION_ARCHIVE_INVALID", () => {
    const archive = service.compressEntries(
      [{ name: "a.txt", data: "hello" }],
      "zip"
    );
    const truncated = archive.subarray(0, archive.byteLength - 12);
    expect(compressionReasonOf(() => service.extract(truncated, "zip"))).toBe(
      "COMPRESSION_ARCHIVE_INVALID"
    );
  });

  it("rejects corrupt gzip bytes as COMPRESSION_ARCHIVE_INVALID", () => {
    const gzip = service.compress("payload", "gzip", "a.txt");
    const corrupted = Buffer.from(gzip);
    corrupted[corrupted.length - 1] ^= 0xff;
    expect(compressionReasonOf(() => service.extract(corrupted, "gzip"))).toBe(
      "COMPRESSION_ARCHIVE_INVALID"
    );
  });

  it("rejects an unsupported format", () => {
    expect(
      compressionReasonOf(() =>
        service.extract(Buffer.alloc(0), "rar" as CompressionFormat)
      )
    ).toBe("COMPRESSION_FORMAT_UNSUPPORTED");
  });
});

describe("CompressionService unsafe entry names", () => {
  const service = new CompressionService();

  it.each([
    "../evil.txt",
    "nested/../../evil.txt",
    "..\\evil.txt",
    "/etc/passwd",
    "C:\\Windows\\System32\\evil.txt",
  ])("rejects the unsafe entry name %s as COMPRESSION_ENTRY_UNSAFE", (name) => {
    expect(compressionReasonOf(() => assertSafeArchiveName(name))).toBe(
      "COMPRESSION_ENTRY_UNSAFE"
    );
  });

  it("fails extraction when a real zip carries a traversal entry", () => {
    const archive = service.compressEntries(
      [{ name: "../escaped.txt", data: "nope" }],
      "zip"
    );
    expect(compressionReasonOf(() => service.extract(archive, "zip"))).toBe(
      "COMPRESSION_ENTRY_UNSAFE"
    );
  });

  it("allows ordinary nested entry names", () => {
    expect(assertSafeArchiveName("a/b/c.txt")).toBe("a/b/c.txt");
    expect(assertSafeArchiveName("a\\b\\c.txt")).toBe("a/b/c.txt");
  });
});

describe("CompressionService empty archives", () => {
  const service = new CompressionService();

  it.each<CompressionFormat>(["zip", "tar"])(
    "creates and extracts an empty %s archive",
    (format) => {
      const archive = service.compressEntries([], format);
      expect(service.extract(archive, format)).toEqual([]);
    }
  );

  it("rejects an empty gzip compress (gzip carries exactly one entry)", () => {
    expect(
      compressionReasonOf(() => service.compressEntries([], "gzip"))
    ).toBe("COMPRESSION_INPUT_INVALID");
  });

  it("round-trips an empty tgz archive", () => {
    const archive = service.compressEntries([], "tgz");
    expect(service.extract(archive, "tgz")).toEqual([]);
  });
});
