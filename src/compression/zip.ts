import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { ArchiveEntry, ArchiveEntryInput } from "./types";
import { compressionError } from "./errors";

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const DEFLATE_METHOD = 8;

let crcTable: Uint32Array | undefined;

function crc32Table(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(bytes: Buffer): number {
  const table = crc32Table();
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    value = table[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function dosTimestamp(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2) & 0x1f) as number);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { time, date: dosDate };
}

function normalizeEntryName(name: string): string {
  return name.replace(/\\/g, "/").replace(/^\/+/, "");
}

function bufferOf(value: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.from(value);
}

export function writeZip(
  entries: readonly ArchiveEntryInput[],
  level = 6
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeEntryName(entry.name);
    if (!name) {
      throw compressionError(
        "ZIP entries require a non-empty name",
        "COMPRESSION_INPUT_INVALID"
      );
    }
    const nameBytes = Buffer.from(name, "utf8");
    const data = bufferOf(entry.data);
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level });
    const store = deflated.length >= data.length;
    const method = store ? STORE_METHOD : DEFLATE_METHOD;
    const payload = store ? data : deflated;
    const mtime = entry.mtime ?? new Date();
    const stamp = dosTimestamp(mtime);
    const mode = entry.mode ?? (name.endsWith("/") ? 0o40755 : 0o100644);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  for (let index = bytes.length - 22; index >= minimum; index -= 1) {
    if (bytes.readUInt32LE(index) === END_SIGNATURE) return index;
  }
  throw compressionError(
    "ZIP archive is missing its end-of-central-directory record",
    "COMPRESSION_ARCHIVE_INVALID"
  );
}

export function readZip(bytes: Buffer): ArchiveEntry[] {
  const end = findEndOfCentralDirectory(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const directoryOffset = bytes.readUInt32LE(end + 16);
  const entries: ArchiveEntry[] = [];
  let cursor = directoryOffset;

  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > bytes.length) {
      throw compressionError(
        "ZIP central directory is truncated",
        "COMPRESSION_ARCHIVE_INVALID"
      );
    }
    if (bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw compressionError(
        "ZIP central directory entry has an invalid signature",
        "COMPRESSION_ARCHIVE_INVALID"
      );
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const time = bytes.readUInt16LE(cursor + 12);
    const date = bytes.readUInt16LE(cursor + 14);
    const expectedCrc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    const name = nameBytes.toString(flags & UTF8_FLAG ? "utf8" : "latin1");

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw compressionError(
        "ZIP64 archives are not supported",
        "COMPRESSION_FORMAT_UNSUPPORTED",
        { entry: name }
      );
    }

    if (localOffset + 30 > bytes.length) {
      throw compressionError(
        "ZIP local file header is truncated",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }
    if (bytes.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw compressionError(
        "ZIP local file header has an invalid signature",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      throw compressionError(
        "ZIP entry data is truncated",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }
    const raw = bytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === STORE_METHOD) {
      data = Buffer.from(raw);
    } else if (method === DEFLATE_METHOD) {
      data = inflateRawSync(raw);
    } else {
      throw compressionError(
        `ZIP compression method ${method} is not supported`,
        "COMPRESSION_FORMAT_UNSUPPORTED",
        { entry: name, method }
      );
    }
    if (data.length !== uncompressedSize) {
      throw compressionError(
        "ZIP entry size does not match its uncompressed size",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }
    if (crc32(data) !== expectedCrc) {
      throw compressionError(
        "ZIP entry failed its CRC32 check",
        "COMPRESSION_ARCHIVE_INVALID",
        { entry: name }
      );
    }

    entries.push({
      name,
      data,
      size: data.length,
      mode: (externalAttributes >>> 16) & 0o7777,
      mtime: dosDateToDate(date, time),
    });

    cursor = nameStart + nameLength + extraLength + commentLength;
  }

  return entries;
}

function dosDateToDate(date: number, time: number): Date {
  const year = ((date >>> 9) & 0x7f) + 1980;
  const month = ((date >>> 5) & 0x0f) - 1;
  const day = date & 0x1f;
  const hours = (time >>> 11) & 0x1f;
  const minutes = (time >>> 5) & 0x3f;
  const seconds = (time & 0x1f) * 2;
  return new Date(year, month, day, hours, minutes, seconds);
}
