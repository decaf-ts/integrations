import type { ArchiveEntry, ArchiveEntryInput } from "./types";
import { compressionError } from "./errors";

const BLOCK_SIZE = 512;
const USTAR_MAGIC = "ustar\u0000";
const USTAR_VERSION = "00";

function bufferOf(value: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.from(value);
}

function writeString(
  header: Buffer,
  offset: number,
  length: number,
  value: string
): void {
  const bytes = Buffer.from(value, "utf8");
  bytes.copy(header, offset, 0, Math.min(bytes.length, length));
}

function writeOctal(
  header: Buffer,
  offset: number,
  length: number,
  value: number
): void {
  const text = value.toString(8).padStart(length - 1, "0");
  header.write(text.slice(-(length - 1)), offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function checksumOf(header: Buffer): number {
  let sum = 0;
  for (let index = 0; index < header.length; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return sum;
}

function normalizeName(name: string): string {
  return name.replace(/\\/g, "/").replace(/^\/+/, "");
}

function splitName(name: string): { prefix: string; name: string } | undefined {
  if (Buffer.byteLength(name, "utf8") <= 100) return { prefix: "", name };
  for (let index = name.length - 1; index > 0; index -= 1) {
    if (name[index] !== "/") continue;
    const prefix = name.slice(0, index);
    const stem = name.slice(index + 1);
    if (
      stem.length > 0 &&
      Buffer.byteLength(stem, "utf8") <= 100 &&
      Buffer.byteLength(prefix, "utf8") <= 155
    ) {
      return { prefix, name: stem };
    }
  }
  return undefined;
}

function buildHeader(
  name: string,
  size: number,
  mode: number,
  mtime: Date,
  type: "0" | "5"
): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE);
  const split = splitName(name);
  if (!split) {
    throw compressionError(
      "TAR entry name is too long for a USTAR header",
      "COMPRESSION_INPUT_INVALID",
      { name }
    );
  }
  writeString(header, 0, 100, split.name);
  writeOctal(header, 100, 8, mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.max(0, Math.floor(mtime.getTime() / 1000)));
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  writeString(header, 257, 6, USTAR_MAGIC);
  writeString(header, 263, 2, USTAR_VERSION);
  writeString(header, 345, 155, split.prefix);
  writeOctal(header, 148, 8, checksumOf(header));
  return header;
}

function paddingFor(size: number): Buffer {
  const remainder = size % BLOCK_SIZE;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK_SIZE - remainder);
}

export function writeTar(entries: readonly ArchiveEntryInput[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const name = normalizeName(entry.name);
    if (!name) {
      throw compressionError(
        "TAR entries require a non-empty name",
        "COMPRESSION_INPUT_INVALID"
      );
    }
    const data = bufferOf(entry.data);
    const mtime = entry.mtime ?? new Date();
    const directory = name.endsWith("/");
    const mode = entry.mode ?? (directory ? 0o755 : 0o644);
    const size = directory ? 0 : data.length;
    if (!splitName(name)) {
      const longName = Buffer.from(`${name}\u0000`, "utf8");
      const longHeader = Buffer.alloc(BLOCK_SIZE);
      writeString(longHeader, 0, 100, "././@LongLink");
      writeOctal(longHeader, 100, 8, 0o644);
      writeOctal(longHeader, 108, 8, 0);
      writeOctal(longHeader, 116, 8, 0);
      writeOctal(longHeader, 124, 12, longName.length);
      writeOctal(
        longHeader,
        136,
        12,
        Math.max(0, Math.floor(mtime.getTime() / 1000))
      );
      longHeader.fill(0x20, 148, 156);
      longHeader[156] = "L".charCodeAt(0);
      writeString(longHeader, 257, 6, USTAR_MAGIC);
      writeString(longHeader, 263, 2, USTAR_VERSION);
      writeOctal(longHeader, 148, 8, checksumOf(longHeader));
      parts.push(longHeader, longName, paddingFor(longName.length));
      parts.push(
        buildHeader(name.slice(-100), size, mode, mtime, directory ? "5" : "0")
      );
    } else {
      parts.push(buildHeader(name, size, mode, mtime, directory ? "5" : "0"));
    }
    if (!directory) parts.push(data, paddingFor(data.length));
  }
  parts.push(Buffer.alloc(BLOCK_SIZE), Buffer.alloc(BLOCK_SIZE));
  return Buffer.concat(parts);
}

function readString(header: Buffer, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && header[end] !== 0) end += 1;
  return header.toString("utf8", offset, end);
}

function readOctal(header: Buffer, offset: number, length: number): number {
  const text = header.toString("ascii", offset, offset + length).replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (text.startsWith("0x") || text.startsWith("0X")) {
    return Number.parseInt(text.slice(2), 16);
  }
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw compressionError(
      "TAR header has an invalid octal field",
      "COMPRESSION_ARCHIVE_INVALID"
    );
  }
  return parsed;
}

function isZeroBlock(block: Buffer): boolean {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

export function readTar(bytes: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let cursor = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;

  while (cursor + BLOCK_SIZE <= bytes.length) {
    const header = bytes.subarray(cursor, cursor + BLOCK_SIZE);
    if (isZeroBlock(header)) break;
    const prefix = readString(header, 345, 155);
    const baseName = readString(header, 0, 100);
    const name = prefix ? `${prefix}/${baseName}` : baseName;
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const mode = readOctal(header, 100, 8) & 0o7777;
    const mtime = new Date(readOctal(header, 136, 12) * 1000);
    const dataStart = cursor + BLOCK_SIZE;
    if (dataStart + size > bytes.length) {
      throw compressionError(
        "TAR entry data is truncated",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }
    const data = bytes.subarray(dataStart, dataStart + size);
    const advance = BLOCK_SIZE + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;

    if (type === "L") {
      pendingLongName = data.toString("utf8").replace(/\0.*$/, "");
      cursor += advance;
      continue;
    }
    if (type === "x") {
      pendingPaxPath = paxPathOf(data.toString("utf8")) ?? pendingPaxPath;
      cursor += advance;
      continue;
    }
    if (type === "g") {
      cursor += advance;
      continue;
    }
    if (type === "0" || type === "\u0000" || type === "7") {
      const resolved = pendingPaxPath ?? pendingLongName ?? name;
      entries.push({
        name: normalizeName(resolved),
        data: Buffer.from(data),
        size,
        mode,
        mtime,
      });
      pendingLongName = undefined;
      pendingPaxPath = undefined;
    }
    cursor += advance;
  }

  return entries;
}

function paxPathOf(record: string): string | undefined {
  const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(record);
  return match ? match[1] : undefined;
}
