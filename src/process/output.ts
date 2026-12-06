export interface BoundedOutputOptions {
  maxBytes: number;
  headBytes?: number;
  tailBytes?: number;
  marker?: string;
}

const DEFAULT_MARKER = "\n…[output truncated]…\n";

function assertMaxBytes(maxBytes: number): number {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(
      `BoundedOutputBuffer maxBytes must be a positive integer, got ${String(maxBytes)}`
    );
  }
  return maxBytes;
}

export class BoundedOutputBuffer {
  private readonly maxBytes: number;
  private readonly headCap: number;
  private readonly tailCap: number;
  private readonly marker: string;
  private head: Buffer = Buffer.alloc(0);
  private tailChunks: Buffer[] = [];
  private tailByteCount = 0;
  private totalByteCount = 0;
  private dropped = false;

  constructor(options: number | BoundedOutputOptions) {
    const resolved = typeof options === "number" ? { maxBytes: options } : options;
    this.maxBytes = assertMaxBytes(resolved.maxBytes);
    const headBytes = resolved.headBytes ?? Math.floor(this.maxBytes / 2);
    const tailBytes = resolved.tailBytes ?? this.maxBytes - headBytes;
    if (
      !Number.isInteger(headBytes) ||
      !Number.isInteger(tailBytes) ||
      headBytes < 0 ||
      tailBytes < 0 ||
      headBytes + tailBytes > this.maxBytes
    ) {
      throw new RangeError(
        `BoundedOutputBuffer headBytes/tailBytes must be non-negative integers that sum to no more than maxBytes (${this.maxBytes})`
      );
    }
    this.headCap = headBytes;
    this.tailCap = tailBytes;
    this.marker = resolved.marker ?? DEFAULT_MARKER;
  }

  get maxBytesLimit(): number {
    return this.maxBytes;
  }

  get totalBytes(): number {
    return this.totalByteCount;
  }

  get retainedBytes(): number {
    return this.head.length + this.tailByteCount;
  }

  get droppedBytes(): number {
    return this.totalByteCount - this.retainedBytes;
  }

  get truncated(): boolean {
    return this.dropped;
  }

  get headBuffer(): Buffer {
    return this.head;
  }

  get tailBuffer(): Buffer {
    return this.tailByteCount === 0
      ? Buffer.alloc(0)
      : Buffer.concat(this.tailChunks, this.tailByteCount);
  }

  append(chunk: Buffer | string): void {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (buffer.length === 0) return;
    this.totalByteCount += buffer.length;

    if (this.head.length < this.headCap) {
      const needed = this.headCap - this.head.length;
      const take = Math.min(needed, buffer.length);
      this.head = Buffer.concat([this.head, buffer.subarray(0, take)]);
      if (take === buffer.length) return;
      buffer = buffer.subarray(take);
    }

    this.pushTail(buffer);
  }

  private pushTail(chunk: Buffer): void {
    this.tailChunks.push(chunk);
    this.tailByteCount += chunk.length;
    while (this.tailByteCount > this.tailCap) {
      const excess = this.tailByteCount - this.tailCap;
      const first = this.tailChunks[0];
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailByteCount -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailByteCount -= excess;
      }
      this.dropped = true;
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat([this.head, ...this.tailChunks], this.retainedBytes);
  }

  toString(): string {
    if (!this.dropped) return this.toBuffer().toString("utf8");
    const head = this.head;
    const markerBytes = Buffer.byteLength(this.marker, "utf8");
    const tailBudget = Math.max(
      0,
      this.maxBytes - head.length - markerBytes
    );
    const tail = this.tailBuffer;
    const visibleTail =
      tail.length > tailBudget ? tail.subarray(tail.length - tailBudget) : tail;
    return (
      head.toString("utf8") + this.marker + visibleTail.toString("utf8")
    );
  }

  get text(): string {
    return this.toString();
  }

  clear(): void {
    this.head = Buffer.alloc(0);
    this.tailChunks = [];
    this.tailByteCount = 0;
    this.totalByteCount = 0;
    this.dropped = false;
  }
}
