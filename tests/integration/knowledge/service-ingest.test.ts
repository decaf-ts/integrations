/**
 * @module integrations/tests/integration/knowledge/service-ingest
 * @summary P2-03 B2-B4: persisted ingest/search/delete lifecycle over the RAM
 * adapter, including idempotent re-ingest and full base teardown.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { RamAdapter } from "@decaf-ts/core/ram";
import {
  InMemoryKnowledgeVectorStore,
  KnowledgeService,
  createKnowledgeChunkRepository,
  createKnowledgeDocumentRepository,
  type KnowledgeScope,
  type KnowledgeVectorStore,
} from "../../../src/knowledge";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

const scope: KnowledgeScope = { owner: "alice", namespace: "ns-ingest" };

interface DeleteCall {
  indexName: string;
  ids: readonly string[];
}

class RecordingStore
  extends InMemoryKnowledgeVectorStore
  implements KnowledgeVectorStore
{
  readonly deleteCalls: DeleteCall[] = [];
  readonly deleteIndexCalls: string[] = [];

  override async delete(
    indexName: string,
    ids: readonly string[]
  ): Promise<void> {
    this.deleteCalls.push({ indexName, ids: [...ids] });
    return super.delete(indexName, ids);
  }

  override async deleteIndex(indexName: string): Promise<void> {
    this.deleteIndexCalls.push(indexName);
    return super.deleteIndex(indexName);
  }
}

describe("KnowledgeService persisted ingest (P2-03 B2-B4)", () => {
  let adapter: RamAdapter;
  let service: KnowledgeService;
  let documentRepository: ReturnType<typeof createKnowledgeDocumentRepository>;

  beforeAll(async () => {
    adapter = new RamAdapter(undefined, `knowledge-ingest-it-${randomUUID()}`);
    await adapter.initialize();
    service = new KnowledgeService({ adapter });
    documentRepository = createKnowledgeDocumentRepository(adapter);
    // Touch the chunk repository factory too, proving the adapter-bound factory
    // works (it is the same factory the service uses).
    createKnowledgeChunkRepository(adapter);
  });

  afterAll(async () => {
    await adapter.shutdown();
  });

  it("ingests a document: persists rows, stores vectors, and searches", async () => {
    const created = await service.createKnowledgeBase(
      {
        name: "kb-ingest",
        provider: "memory",
        chunking: { size: 30, overlap: 5 },
        topK: 5,
      },
      scope
    );

    const text =
      "alpha beta gamma delta alpha epsilon zeta eta theta alpha iota";
    const ingest = await service.ingestDocument(
      created.id,
      { id: "doc-ingest-1", text, metadata: { source: "unit" } },
      scope
    );
    expect(ingest.documentId).toBe("doc-ingest-1");
    expect(ingest.chunkIds.length).toBeGreaterThan(0);

    const chunks = await service.listChunks(created.id);
    expect(chunks.map((chunk) => chunk.id).sort()).toEqual(
      [...ingest.chunkIds].sort()
    );
    expect(chunks.every((chunk) => chunk.documentId === "doc-ingest-1")).toBe(
      true
    );
    expect(chunks.map((chunk) => chunk.index).sort((a, b) => a - b)).toEqual(
      ingest.chunks.map((chunk) => chunk.index).sort((a, b) => a - b)
    );

    const document = await documentRepository.read("doc-ingest-1");
    expect(document.knowledgeBaseId).toBe(created.id);
    expect(document.text).toBe(text);
    expect(document.metadata).toMatchObject({ source: "unit" });

    const matches = await service.search(created.id, "alpha", {}, scope);
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      expect(ingest.chunkIds).toContain(match.id);
    }
  });

  it("re-ingesting the same document id is idempotent and drops stale vectors", async () => {
    const created = await service.createKnowledgeBase(
      {
        name: "kb-reingest",
        provider: "memory",
        chunking: { size: 30, overlap: 5 },
      },
      scope
    );

    const longText =
      "alpha beta gamma delta alpha epsilon zeta eta theta alpha iota kappa lambda";
    const first = await service.ingestDocument(
      created.id,
      { id: "doc-reingest-1", text: longText },
      scope
    );
    expect(first.chunkIds.length).toBeGreaterThan(1);

    const second = await service.ingestDocument(
      created.id,
      { id: "doc-reingest-1", text: "single chunk text" },
      scope
    );
    expect(second.chunkIds).toEqual(["doc-reingest-1:0"]);

    const rows = await service.listChunks(created.id);
    expect(rows.map((chunk) => chunk.id)).toEqual(["doc-reingest-1:0"]);

    const matches = await service.search(created.id, "alpha", {}, scope);
    expect(matches.map((match) => match.id)).not.toContain("doc-reingest-1:1");
    expect(matches.map((match) => match.id)).not.toContain("doc-reingest-1:2");
    for (const match of matches) {
      expect(second.chunkIds).toContain(match.id);
    }
  });

  it("deletes a document's rows/vectors, then a base's rows and index", async () => {
    const store = new RecordingStore();
    const deleting = new KnowledgeService({ adapter, vectorStore: store });

    const created = await deleting.createKnowledgeBase(
      {
        name: "kb-delete",
        provider: "memory",
        chunking: { size: 20, overlap: 0 },
      },
      scope
    );

    const doc1 = await deleting.ingestDocument(
      created.id,
      { id: "doc-del-1", text: "alpha beta gamma delta epsilon" },
      scope
    );
    const doc2 = await deleting.ingestDocument(
      created.id,
      { id: "doc-del-2", text: "zeta eta theta iota kappa" },
      scope
    );

    const deleted = await deleting.deleteDocument(
      created.id,
      "doc-del-1",
      scope
    );
    expect([...deleted.deletedChunkIds].sort()).toEqual(
      [...doc1.chunkIds].sort()
    );
    expect(store.deleteCalls.length).toBeGreaterThan(0);

    const remaining = await deleting.listChunks(created.id);
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.every((chunk) => chunk.documentId === "doc-del-2")).toBe(
      true
    );
    await expect(
      documentRepository.read("doc-del-1")
    ).rejects.toBeInstanceOf(NotFoundError);

    const search = await deleting.search(created.id, "zeta", {}, scope);
    for (const match of search) {
      expect(doc2.chunkIds).toContain(match.id);
    }

    await deleting.deleteKnowledgeBase(created.id, scope);
    expect(store.deleteIndexCalls).toContain(created.indexName);
    expect(await deleting.listChunks(created.id)).toEqual([]);
    await expect(
      documentRepository.read("doc-del-2")
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      deleting.getKnowledgeBase(created.id, scope)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
