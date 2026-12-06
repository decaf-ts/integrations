export type CompressionFormat = "gzip" | "zip" | "tar" | "tgz";

export interface ArchiveEntryInput {
  name: string;
  data: Buffer | Uint8Array | string;
  mode?: number;
  mtime?: Date;
}

export interface ArchiveEntry {
  name: string;
  data: Buffer;
  size: number;
  mode: number;
  mtime: Date;
}

export interface CompressionOptions {
  level?: number;
}
