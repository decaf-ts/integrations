import { gzipSync, gunzipSync } from "node:zlib";
import type {
  ArchiveEntry,
  ArchiveEntryInput,
  CompressionFormat,
  CompressionOptions,
} from "./types";
import { CompressionError, compressionError } from "./errors";
import { readTar, writeTar } from "./tar";
import { readZip, writeZip } from "./zip";

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const GZIP_MAGIC = [0x1f, 0x8b];

function bufferOf(value: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.from(value);
}

function clampLevel(level: number | undefined): number {
  if (level === undefined || !Number.isFinite(level)) return 6;
  return Math.min(9, Math.max(0, Math.floor(level)));
}

function isGzip(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1];
}

function isZip(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === ZIP_MAGIC[0] &&
    bytes[1] === ZIP_MAGIC[1] &&
    bytes[2] === ZIP_MAGIC[2] &&
    bytes[3] === ZIP_MAGIC[3]
  );
}

function isTar(bytes: Buffer): boolean {
  return bytes.length >= 262 && bytes.toString("ascii", 257, 262) === "ustar";
}

export function assertSafeArchiveName(name: string): string {
  const normalized = name.replace(/\\/g, "/");
  if (
    normalized.includes("\u0000") ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw compressionError(
      `Archive entry '${name}' has an unsafe absolute path`,
      "COMPRESSION_ENTRY_UNSAFE",
      { entry: name }
    );
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw compressionError(
      `Archive entry '${name}' escapes the destination directory`,
      "COMPRESSION_ENTRY_UNSAFE",
      { entry: name }
    );
  }
  return normalized;
}

export class CompressionService {
  constructor(private readonly options: CompressionOptions = {}) {}

  compress(
    data: Buffer | Uint8Array | string,
    format: CompressionFormat,
    fileName = "file"
  ): Buffer {
    return this.compressEntries([{ name: fileName, data }], format);
  }

  compressEntries(
    entries: readonly ArchiveEntryInput[],
    format: CompressionFormat
  ): Buffer {
    const level = clampLevel(this.options.level);
    switch (format) {
      case "gzip":
        if (entries.length !== 1) {
          throw compressionError(
            "gzip compression accepts exactly one entry",
            "COMPRESSION_INPUT_INVALID",
            { entries: entries.length }
          );
        }
        return gzipSync(bufferOf(entries[0].data), { level });
      case "zip":
        return writeZip(entries, level);
      case "tar":
        return writeTar(entries);
      case "tgz":
        return gzipSync(writeTar(entries), { level });
      default:
        throw compressionError(
          `Unsupported compression format '${String(format)}'`,
          "COMPRESSION_FORMAT_UNSUPPORTED"
        );
    }
  }

  gunzip(data: Buffer | Uint8Array): Buffer {
    try {
      return gunzipSync(bufferOf(data));
    } catch (error) {
      throw compressionError(
        `gzip decompression failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "COMPRESSION_ARCHIVE_INVALID"
      );
    }
  }

  extract(
    data: Buffer | Uint8Array,
    format: CompressionFormat
  ): ArchiveEntry[] {
    const bytes = bufferOf(data);
    try {
      switch (format) {
        case "zip":
          return readZip(bytes).map((entry) => ({
            ...entry,
            name: assertSafeArchiveName(entry.name),
          }));
        case "tar":
          return readTar(bytes).map((entry) => ({
            ...entry,
            name: assertSafeArchiveName(entry.name),
          }));
        case "tgz":
          return readTar(this.gunzip(bytes)).map((entry) => ({
            ...entry,
            name: assertSafeArchiveName(entry.name),
          }));
        case "gzip":
          return [
            {
              name: "data",
              data: this.gunzip(bytes),
              size: 0,
              mode: 0o644,
              mtime: new Date(),
            },
          ].map((entry) => ({ ...entry, size: entry.data.length }));
        default:
          throw compressionError(
            `Unsupported compression format '${String(format)}'`,
            "COMPRESSION_FORMAT_UNSUPPORTED"
          );
      }
    } catch (error) {
      if (error instanceof CompressionError) throw error;
      throw compressionError(
        `Archive extraction failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "COMPRESSION_ARCHIVE_INVALID"
      );
    }
  }

  detect(data: Buffer | Uint8Array, fileName?: string): CompressionFormat | undefined {
    const bytes = bufferOf(data);
    const lower = fileName?.toLowerCase() ?? "";
    if (isZip(bytes)) return "zip";
    if (isGzip(bytes)) {
      if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) return "tgz";
      try {
        if (isTar(this.gunzip(bytes))) return "tgz";
      } catch {
        return "gzip";
      }
      return "gzip";
    }
    if (isTar(bytes)) return "tar";
    if (lower.endsWith(".zip")) return "zip";
    if (lower.endsWith(".tar")) return "tar";
    if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) return "tgz";
    if (lower.endsWith(".gz")) return "gzip";
    return undefined;
  }
}

export {
  readTar,
  readZip,
  writeTar,
  writeZip,
  type ArchiveEntry,
  type ArchiveEntryInput,
  type CompressionFormat,
  type CompressionOptions,
};
