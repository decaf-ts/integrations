import { BoundedOutputBuffer } from "../../../src/process";

describe("BoundedOutputBuffer", () => {
  it("caps retained bytes and preserves the head and tail fragments when truncated", () => {
    const maxBytes = 128;
    const headBytes = 48;
    const tailBytes = 40;
    const buffer = new BoundedOutputBuffer({ maxBytes, headBytes, tailBytes });

    const head = "H".repeat(80);
    const middle = "M".repeat(1000);
    const tail = "T".repeat(200);
    buffer.append(head);
    buffer.append(middle);
    buffer.append(tail);

    expect(buffer.maxBytesLimit).toBe(maxBytes);
    expect(buffer.totalBytes).toBe(head.length + middle.length + tail.length);
    expect(buffer.truncated).toBe(true);
    expect(buffer.retainedBytes).toBeLessThanOrEqual(maxBytes);
    expect(buffer.droppedBytes).toBe(
      buffer.totalBytes - buffer.retainedBytes
    );

    expect(buffer.headBuffer.toString("utf8")).toBe("H".repeat(headBytes));
    expect(buffer.tailBuffer.toString("utf8")).toBe("T".repeat(tailBytes));
    expect(buffer.toBuffer().toString("utf8")).toBe(
      "H".repeat(headBytes) + "T".repeat(tailBytes)
    );

    const text = buffer.text;
    expect(text.startsWith("H".repeat(headBytes))).toBe(true);
    expect(text.endsWith("T".repeat(tailBytes))).toBe(true);
    expect(text).toContain("truncated");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(maxBytes);
  });

  it("returns the full content when the retained bytes fit within the cap", () => {
    const buffer = new BoundedOutputBuffer(1024);
    buffer.append("hello ");
    buffer.append("world");

    expect(buffer.truncated).toBe(false);
    expect(buffer.totalBytes).toBe(11);
    expect(buffer.retainedBytes).toBe(11);
    expect(buffer.droppedBytes).toBe(0);
    expect(buffer.text).toBe("hello world");
    expect(buffer.toString()).toBe("hello world");
    expect(buffer.toBuffer().toString("utf8")).toBe("hello world");

    buffer.clear();
    expect(buffer.text).toBe("");
    expect(buffer.totalBytes).toBe(0);
    expect(buffer.retainedBytes).toBe(0);
    expect(buffer.truncated).toBe(false);
  });
});
