/**
 * @module integrations/knowledge/chunking
 * @summary Deterministic text chunking for the knowledge lifecycle (P2-03).
 * @description Splits one document into bounded, overlapping chunks before
 * embedding. Boundaries prefer paragraph or sentence separators when the
 * configured splitter asks for them, falling back to a hard character window.
 * The output is deterministic for a given text and configuration so re-ingesting
 * the same document produces the same chunks.
 */
import {
  normalizeKnowledgeChunking,
} from "./config";
import type { KnowledgeChunkingConfig } from "./types";

/**
 * Finds the best boundary to cut a window at, given the splitter.
 *
 * @param window - The candidate window text.
 * @param splitter - The configured splitter.
 * @param minimum - The minimum boundary offset worth using.
 * @returns The cut offset within the window, or `-1` when no boundary qualifies.
 */
function boundaryOffset(
  window: string,
  splitter: KnowledgeChunkingConfig["splitter"],
  minimum: number
): number {
  if (splitter === "paragraph") {
    const cut = window.lastIndexOf("\n\n");
    return cut >= minimum ? cut + 2 : -1;
  }
  if (splitter === "sentence") {
    let best = -1;
    for (const marker of [". ", "! ", "? ", ".\n", "!\n", "?\n"]) {
      const cut = window.lastIndexOf(marker);
      if (cut > best) best = cut;
    }
    return best >= minimum ? best + 1 : -1;
  }
  return -1;
}

/**
 * Splits a document into bounded, overlapping chunks.
 *
 * @param text - The document text.
 * @param chunking - The chunking configuration (defaults applied when omitted).
 * @returns The non-empty chunks, in document order.
 */
export function chunkKnowledgeText(
  text: string,
  chunking?: KnowledgeChunkingConfig
): string[] {
  if (typeof text !== "string" || text.trim() === "") return [];
  const config = normalizeKnowledgeChunking(chunking);
  const size = config.size;
  const overlap = config.overlap ?? 0;
  const splitter = config.splitter;
  if (text.length <= size) return [text];

  const chunks: string[] = [];
  const minimumBoundary = Math.floor(size * 0.4);
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const cut = boundaryOffset(window, splitter, minimumBoundary);
      if (cut > 0) end = start + cut;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}
