import type {
  JobAppendOptions,
  JobChannel,
  JobChunk,
  JobOutputRead,
} from "./types";

interface RingChunk {
  at: number;
  text: string;
  bytes: number;
  channel?: JobChannel;
  gapBefore?: true;
}

function utf8Tail(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, "utf8");
  let start = raw.length - maxBytes;
  while (start < raw.length && ((raw[start] as number) & 0xc0) === 0x80) {
    start += 1;
  }
  const tail = raw.subarray(start);
  return { text: tail.toString("utf8"), bytes: tail.length };
}

export class OutputRing {
  private readonly chunks: RingChunk[] = [];
  retainedBytes = 0;
  total = 0;
  earliest = 0;

  append(
    text: string,
    options: JobAppendOptions | undefined,
    cap: number
  ): boolean {
    if (text.length === 0) return false;
    const bytes = Buffer.byteLength(text, "utf8");
    const chunk: RingChunk = { at: this.total, text, bytes };
    if (options?.channel !== undefined) chunk.channel = options.channel;
    if (options?.gapBefore !== undefined) chunk.gapBefore = options.gapBefore;
    this.chunks.push(chunk);
    this.total += bytes;
    this.retainedBytes += bytes;
    this.trim(cap);
    return true;
  }

  trim(cap: number): void {
    const bounded = Math.max(1, Math.floor(cap));
    while (this.retainedBytes > bounded && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (dropped === undefined) break;
      this.retainedBytes -= dropped.bytes;
    }
    const single = this.chunks.length === 1 ? this.chunks[0] : undefined;
    if (single !== undefined && single.bytes > bounded) {
      const tail = utf8Tail(single.text, bounded);
      single.at += single.bytes - tail.bytes;
      single.text = tail.text;
      single.bytes = tail.bytes;
      single.gapBefore = true;
      this.retainedBytes = tail.bytes;
    }
    this.earliest = this.chunks[0]?.at ?? this.total;
  }

  readFrom(from: number): JobOutputRead {
    const chunks: JobChunk[] = [];
    for (const chunk of this.chunks) {
      if (chunk.at + chunk.bytes <= from) continue;
      const copy: JobChunk = { at: chunk.at, text: chunk.text };
      if (chunk.channel !== undefined) copy.channel = chunk.channel;
      if (chunk.gapBefore !== undefined) copy.gapBefore = chunk.gapBefore;
      chunks.push(copy);
    }
    return { chunks, next: this.total, lossy: from < this.earliest };
  }
}
