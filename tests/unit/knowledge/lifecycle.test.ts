/**
 * @module integrations/tests/unit/knowledge/lifecycle
 * @summary Unit coverage for the P2-03 offline knowledge lifecycle with no
 * persistence adapter (in-memory store + hashing embedder).
 */
import { describe, it, expect } from "@jest/globals";
import {
  KnowledgeService,
  KnowledgeValidationError,
  normalizeKnowledgeBaseConfig,
} from "../../../src/knowledge";

function offlineConfig(indexSeed: string) {
  return normalizeKnowledgeBaseConfig({
    name: `offline-${indexSeed}`,
    provider: "memory",
    chunking: { size: 24, overlap: 0 },
    topK: 10,
  });
}

describe("KnowledgeService offline lifecycle (P2-03)", () => {
  it("reports no persistence and exposes the lifecycle", async () => {
    const service = new KnowledgeService();
    expect(service.hasPersistence).toBe(false);

    const config = offlineConfig("lifecycle");
    const text =
      "alpha beta gamma delta alpha epsilon zeta eta theta alpha";

    const ingest = await service.ingestDocument(config, {
      id: "doc-offline",
      text,
      metadata: { source: "unit" },
    });
    expect(ingest.documentId).toBe("doc-offline");
    expect(ingest.chunkIds.length).toBeGreaterThan(0);
    expect(ingest.chunks).toHaveLength(ingest.chunkIds.length);
    expect(ingest.chunks.map((chunk) => chunk.id)).toEqual(ingest.chunkIds);

    const matches = await service.search(config, "alpha");
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      expect(ingest.chunkIds).toContain(match.id);
    }

    const deleted = await service.deleteDocument(config, "doc-offline");
    expect([...deleted.deletedChunkIds].sort()).toEqual(
      [...ingest.chunkIds].sort()
    );

    // Every vector for the document is gone after deletion.
    expect(await service.search(config, "alpha")).toEqual([]);
  });

  it("namespaces separate indexes so two bases do not collide", async () => {
    const service = new KnowledgeService();
    const first = offlineConfig("first");
    const second = offlineConfig("second");

    await service.ingestDocument(first, { id: "doc-1", text: "alpha alpha" });
    expect(await service.search(second, "alpha")).toEqual([]);

    const matches = await service.search(first, "alpha");
    expect(matches.length).toBeGreaterThan(0);
  });

  it("rejects empty document text and empty query text", async () => {
    const service = new KnowledgeService();
    const config = offlineConfig("validation");
    await expect(
      service.ingestDocument(config, { text: "   " })
    ).rejects.toBeInstanceOf(KnowledgeValidationError);
    await expect(service.search(config, "   ")).rejects.toBeInstanceOf(
      KnowledgeValidationError
    );
  });

  it("returns [] when searching before anything is ingested", async () => {
    const service = new KnowledgeService();
    const config = offlineConfig("empty");
    expect(await service.search(config, "alpha")).toEqual([]);
  });
});
