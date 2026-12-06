/**
 * @module integrations/tests/integration/a2a/service
 * @summary P2-04: persisted A2A binding lifecycle over the RAM adapter,
 * owner/namespace scoping, persisted-authoritative binding resolution, cached
 * agent cards, and client delegation.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { RamAdapter } from "@decaf-ts/core/ram";
import {
  A2AAccessError,
  A2AService,
  type A2AAgentCard,
  type A2AClient,
  type A2AMessage,
  type A2AScope,
  type A2ASendResult,
} from "../../../src/a2a";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

const scope: A2AScope = { owner: "alice", namespace: "ns-1" };
const otherScope: A2AScope = { owner: "bob", namespace: "ns-1" };
const PUBLIC_URL = "https://agent.example.com";

interface ClientCall {
  method: string;
  config: unknown;
  argument: unknown;
}

describe("A2AService persistence + scope (P2-04)", () => {
  let adapter: RamAdapter;
  let service: A2AService;
  const calls: ClientCall[] = [];
  let cardResult: A2AAgentCard;

  const client = {
    async resolveAgentCard(config: unknown): Promise<A2AAgentCard> {
      calls.push({ method: "resolveAgentCard", config, argument: undefined });
      return cardResult;
    },
    async sendMessage(
      config: unknown,
      message: string | A2AMessage
    ): Promise<A2ASendResult> {
      calls.push({ method: "sendMessage", config, argument: message });
      return { task: { id: "task-9", status: { state: "working" } } };
    },
    async getTask(config: unknown, taskId: string) {
      calls.push({ method: "getTask", config, argument: taskId });
      return { id: taskId, status: { state: "working" as const } };
    },
    async cancelTask(config: unknown, taskId: string) {
      calls.push({ method: "cancelTask", config, argument: taskId });
      return { id: taskId, status: { state: "canceled" as const } };
    },
  } as unknown as A2AClient;

  beforeAll(async () => {
    adapter = new RamAdapter(undefined, `a2a-it-${randomUUID()}`);
    await adapter.initialize();
    service = new A2AService({ adapter, client });
  });

  afterAll(async () => {
    await adapter.shutdown();
  });

  it("reports persistence and stamps owner/namespace from scope", async () => {
    expect(service.hasPersistence).toBe(true);

    const created = await service.registerAgent(
      { id: "agent-scoped", name: "scoped-agent", url: PUBLIC_URL },
      scope
    );

    expect(created.id).toBe("agent-scoped");
    expect(created.owner).toBe("alice");
    expect(created.namespace).toBe("ns-1");
    expect(created.createdAt).toBeInstanceOf(Date);

    const read = await service.getAgent("agent-scoped", scope);
    expect(read.name).toBe("scoped-agent");

    const config = await service.getAgentConfig("agent-scoped", scope);
    expect(config).toMatchObject({
      id: "agent-scoped",
      name: "scoped-agent",
      url: `${PUBLIC_URL}/`,
    });
  });

  it("lists only the bindings visible in the caller's scope", async () => {
    await service.registerAgent(
      { id: "agent-list", name: "list-agent", url: PUBLIC_URL },
      scope
    );

    const mine = await service.listAgents(scope);
    expect(mine.map((row) => row.id)).toContain("agent-list");

    const theirs = await service.listAgents(otherScope);
    expect(theirs.map((row) => row.id)).not.toContain("agent-list");
  });

  it("rejects cross-scope reads, resolution and deletes with A2AAccessError", async () => {
    await service.registerAgent(
      { id: "agent-guarded", name: "guarded", url: PUBLIC_URL },
      scope
    );

    await expect(
      service.getAgent("agent-guarded", otherScope)
    ).rejects.toBeInstanceOf(A2AAccessError);

    await expect(
      service.resolveBinding(
        { id: "agent-guarded", name: "spoof", url: PUBLIC_URL },
        otherScope
      )
    ).rejects.toBeInstanceOf(A2AAccessError);

    await expect(
      service.deleteAgent("agent-guarded", otherScope)
    ).rejects.toBeInstanceOf(A2AAccessError);
  });

  it("resolves a persisted binding authoritatively", async () => {
    await service.registerAgent(
      {
        id: "agent-stored",
        name: "stored-name",
        description: "stored description",
        url: "https://stored.example.com",
      },
      scope
    );

    const resolved = await service.resolveBinding(
      {
        id: "agent-stored",
        name: "spoofed-name",
        url: "https://spoofed.example.com",
      },
      scope
    );

    expect(resolved.name).toBe("stored-name");
    expect(resolved.description).toBe("stored description");
    expect(resolved.url).toBe("https://stored.example.com/");
  });

  it("fails to resolve an unknown persisted binding", async () => {
    await expect(
      service.resolveBinding(
        { id: "agent-missing", name: "x", url: PUBLIC_URL },
        scope
      )
    ).rejects.toMatchObject({ name: "A2AValidationError" });
  });

  it("resolves an inline binding when it has no persisted id", async () => {
    const resolved = await service.resolveBinding(
      { name: "inline", url: PUBLIC_URL },
      scope
    );
    expect(resolved).toMatchObject({
      name: "inline",
      url: `${PUBLIC_URL}/`,
      retries: 2,
    });
  });

  it("resolves a persisted binding by id", async () => {
    await service.registerAgent(
      { id: "agent-by-id", name: "by-id", url: PUBLIC_URL },
      scope
    );
    const resolved = await service.resolveBinding("agent-by-id", scope);
    expect(resolved).toMatchObject({ id: "agent-by-id", name: "by-id" });
  });

  it("resolves, caches and reads back the agent card", async () => {
    cardResult = {
      name: "Resolved Remote",
      description: "card description",
      capabilities: { streaming: true },
    };
    await service.registerAgent(
      { id: "agent-card", name: "card-agent", url: PUBLIC_URL },
      scope
    );

    const card = await service.resolveAgentCard("agent-card", scope);
    expect(card).toEqual(cardResult);

    const cached = await service.cachedAgentCard("agent-card", scope);
    expect(cached).toMatchObject({
      name: "Resolved Remote",
      capabilities: { streaming: true },
    });

    const stored = await service.getAgent("agent-card", scope);
    expect(stored.card).toMatchObject({ name: "Resolved Remote" });
    expect(calls.some((call) => call.method === "resolveAgentCard")).toBe(true);
  });

  it("delegates sendMessage, getTask and cancelTask to the injected client", async () => {
    await service.registerAgent(
      { id: "agent-send", name: "sender", url: PUBLIC_URL },
      scope
    );
    calls.length = 0;

    const sent = await service.sendMessage("agent-send", "hello", scope);
    expect(sent.task?.id).toBe("task-9");
    expect(calls[0]).toMatchObject({
      method: "sendMessage",
      argument: "hello",
    });
    expect((calls[0].config as { id?: string }).id).toBe("agent-send");

    const task = await service.getTask("agent-send", "task-42", scope);
    expect(task.id).toBe("task-42");
    expect(calls[1]).toMatchObject({ method: "getTask", argument: "task-42" });

    const canceled = await service.cancelTask(
      "agent-send",
      "task-43",
      scope
    );
    expect(canceled.status.state).toBe("canceled");
    expect(calls[2]).toMatchObject({
      method: "cancelTask",
      argument: "task-43",
    });
  });

  it("deletes a scoped binding", async () => {
    await service.registerAgent(
      { id: "agent-delete", name: "delete-me", url: PUBLIC_URL },
      scope
    );

    await service.deleteAgent("agent-delete", scope);

    await expect(
      service.getAgent("agent-delete", scope)
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("requires a repository or adapter for persistence operations", async () => {
    const inline = new A2AService();
    expect(inline.hasPersistence).toBe(false);

    const resolved = await inline.resolveBinding({
      name: "inline-only",
      url: PUBLIC_URL,
    });
    expect(resolved.name).toBe("inline-only");

    await expect(
      inline.registerAgent({ name: "x", url: PUBLIC_URL })
    ).rejects.toMatchObject({ name: "A2AValidationError" });
  });
});
