/**
 * @module integrations/tests/integration/knowledge/service-persistence
 * @summary P2-03 B1: persisted knowledge-base lifecycle over the RAM adapter,
 * including owner/namespace scoping.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { RamAdapter } from "@decaf-ts/core/ram";
import {
  KnowledgeAccessError,
  KnowledgeService,
  type KnowledgeScope,
} from "../../../src/knowledge";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

const scope: KnowledgeScope = { owner: "alice", namespace: "ns-1" };
const otherScope: KnowledgeScope = { owner: "bob", namespace: "ns-1" };

describe("KnowledgeService persistence + scope (P2-03 B1)", () => {
  let adapter: RamAdapter;
  let service: KnowledgeService;

  beforeAll(async () => {
    adapter = new RamAdapter(undefined, `knowledge-base-it-${randomUUID()}`);
    await adapter.initialize();
    service = new KnowledgeService({ adapter });
  });

  afterAll(async () => {
    await adapter.shutdown();
  });

  it("reports persistence and stamps owner/namespace from scope", async () => {
    expect(service.hasPersistence).toBe(true);

    const created = await service.createKnowledgeBase(
      { name: "kb-scoped", provider: "memory" },
      scope
    );
    expect(created.id).toBeDefined();
    expect(created.owner).toBe("alice");
    expect(created.namespace).toBe("ns-1");
    expect(created.indexName).toBeDefined();

    const read = await service.getKnowledgeBase(created.id, scope);
    expect(read.id).toBe(created.id);
    expect(read.name).toBe("kb-scoped");

    const config = await service.getKnowledgeBaseConfig(created.id, scope);
    expect(config).toMatchObject({
      id: created.id,
      name: "kb-scoped",
      provider: "memory",
    });
  });

  it("enforces read/list scope", async () => {
    const created = await service.createKnowledgeBase(
      { name: "kb-access", provider: "memory" },
      scope
    );

    await expect(
      service.getKnowledgeBase(created.id, otherScope)
    ).rejects.toBeInstanceOf(KnowledgeAccessError);

    const mine = await service.listKnowledgeBases(scope);
    expect(mine.map((row) => row.id)).toContain(created.id);

    const theirs = await service.listKnowledgeBases(otherScope);
    expect(theirs.map((row) => row.id)).not.toContain(created.id);

    await expect(
      service.updateKnowledgeBase(created.id, { name: "hijack" }, otherScope)
    ).rejects.toBeInstanceOf(KnowledgeAccessError);
  });

  it("updates and deletes a scoped knowledge base", async () => {
    const created = await service.createKnowledgeBase(
      { name: "kb-update", provider: "memory" },
      scope
    );

    const updated = await service.updateKnowledgeBase(
      created.id,
      { name: "kb-updated", description: "after update", topK: 3 },
      scope
    );
    expect(updated.name).toBe("kb-updated");
    expect(updated.description).toBe("after update");
    expect(updated.topK).toBe(3);

    const reread = await service.getKnowledgeBase(created.id, scope);
    expect(reread.name).toBe("kb-updated");
    expect(reread.topK).toBe(3);

    await service.deleteKnowledgeBase(created.id, scope);
    await expect(
      service.getKnowledgeBase(created.id, scope)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
