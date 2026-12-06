/**
 * @module integrations/tests/unit/knowledge/chunking
 * @summary Unit coverage for the P2-03 deterministic text chunking.
 */
import { describe, it, expect } from "@jest/globals";
import { chunkKnowledgeText } from "../../../src/knowledge";

describe("chunkKnowledgeText (P2-03)", () => {
  it("returns [] for empty or whitespace-only text", () => {
    expect(chunkKnowledgeText("")).toEqual([]);
    expect(chunkKnowledgeText("   \n\t ")).toEqual([]);
  });

  it("returns the text unchanged when it fits in one chunk", () => {
    const text = "a short document";
    expect(chunkKnowledgeText(text, { size: 100 })).toEqual([text]);
  });

  it("respects the chunk size and overlap for the fixed splitter", () => {
    const text = "abcdefghij".repeat(10); // 100 chars, no whitespace
    const size = 20;
    const overlap = 5;
    const chunks = chunkKnowledgeText(text, { size, overlap, splitter: "fixed" });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(size);
    }
    // Adjacent chunks share exactly `overlap` characters.
    for (let index = 0; index < chunks.length - 1; index += 1) {
      const tail = chunks[index].slice(-overlap);
      const head = chunks[index + 1].slice(0, overlap);
      expect(head).toBe(tail);
    }
    // Reconstructs the original text when overlap is stitched back in.
    let rebuilt = chunks[0];
    for (let index = 1; index < chunks.length; index += 1) {
      rebuilt += chunks[index].slice(overlap);
    }
    expect(rebuilt.slice(0, text.length)).toBe(text);
  });

  it("is deterministic for a given text and configuration", () => {
    const text = "One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten.";
    const config = { size: 24, overlap: 4, splitter: "sentence" as const };
    expect(chunkKnowledgeText(text, config)).toEqual(
      chunkKnowledgeText(text, config)
    );
  });

  it("prefers sentence boundaries", () => {
    const text =
      "Alpha beta gamma. Delta epsilon zeta. Eta theta iota. Kappa lambda mu.";
    const chunks = chunkKnowledgeText(text, {
      size: 30,
      overlap: 0,
      splitter: "sentence",
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.endsWith(".")).toBe(true);
    }
  });

  it("prefers paragraph boundaries", () => {
    const paragraphs = [
      "First paragraph here",
      "Second paragraph here",
      "Third paragraph here",
    ];
    const text = paragraphs.join("\n\n");
    const chunks = chunkKnowledgeText(text, {
      size: 40,
      overlap: 0,
      splitter: "paragraph",
    });
    expect(chunks).toEqual(paragraphs);
    // No chunk splits a paragraph: each is composed of whole paragraphs.
    for (const chunk of chunks) {
      for (const piece of chunk.split("\n\n")) {
        expect(paragraphs).toContain(piece);
      }
    }
  });
});
