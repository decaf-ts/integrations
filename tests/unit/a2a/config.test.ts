/**
 * @module integrations/tests/unit/a2a/config
 * @summary Unit coverage for the P2-04 A2A configuration normalization,
 * JSON parsing, and resource-descriptor projection helpers.
 */
import { describe, it, expect } from "@jest/globals";
import {
  A2A_DEFAULT_BACKOFF_MS,
  A2A_DEFAULT_MAX_BACKOFF_MS,
  A2A_DEFAULT_RETRIES,
  A2A_DEFAULT_TIMEOUT_MS,
  A2A_DEFAULT_CARD_PATH,
  A2AValidationError,
  a2aAgentCardFromJson,
  a2aAgentConfigFromParameters,
  a2aMessageOf,
  a2aResourceDescriptorOf,
  a2aTaskFromJson,
  mergeA2AAgentConfig,
  normalizeA2AAgentConfig,
  type A2AAgentConfig,
} from "../../../src/a2a";

const PUBLIC_URL = "https://agent.example.com";

function baseConfig(
  overrides: Partial<A2AAgentConfig> = {}
): A2AAgentConfig {
  return { name: "remote-agent", url: PUBLIC_URL, ...overrides };
}

describe("normalizeA2AAgentConfig (P2-04)", () => {
  it("applies the documented defaults to a valid config", () => {
    const normalized = normalizeA2AAgentConfig(baseConfig());

    expect(normalized).toMatchObject({
      name: "remote-agent",
      url: `${PUBLIC_URL}/`,
      protocolVersion: "0.3",
      credentials: "same-origin",
      retries: A2A_DEFAULT_RETRIES,
      backoffMs: A2A_DEFAULT_BACKOFF_MS,
      maxBackoffMs: A2A_DEFAULT_MAX_BACKOFF_MS,
      timeoutMs: A2A_DEFAULT_TIMEOUT_MS,
    });
  });

  it("keeps explicit valid options", () => {
    const normalized = normalizeA2AAgentConfig(
      baseConfig({
        id: "agent-1",
        description: "a remote agent",
        protocolVersion: "1.0",
        credentials: "include",
        retries: 0,
        backoffMs: 0,
        maxBackoffMs: 10,
        timeoutMs: 500,
        metadata: { tier: "gold" },
      })
    );

    expect(normalized).toMatchObject({
      id: "agent-1",
      description: "a remote agent",
      protocolVersion: "1.0",
      credentials: "include",
      retries: 0,
      backoffMs: 0,
      maxBackoffMs: 10,
      timeoutMs: 500,
      metadata: { tier: "gold" },
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", "   "],
    ["not a url", "not a url"],
    ["non-http", "ftp://agent.example.com"],
  ])("rejects a %s url with A2AValidationError", (_label, url) => {
    expect(() =>
      normalizeA2AAgentConfig({ name: "remote", url: url as string })
    ).toThrow(A2AValidationError);
  });

  it("rejects a url that embeds credentials", () => {
    expect(() =>
      normalizeA2AAgentConfig(
        baseConfig({ url: "https://user:pass@agent.example.com" })
      )
    ).toThrow(A2AValidationError);
  });

  it("rejects an unsupported protocol version", () => {
    expect(() =>
      normalizeA2AAgentConfig(
        baseConfig({ protocolVersion: "2.0" as never })
      )
    ).toThrow(A2AValidationError);
  });

  it("rejects an unsupported credentials mode", () => {
    expect(() =>
      normalizeA2AAgentConfig(baseConfig({ credentials: "always" as never }))
    ).toThrow(A2AValidationError);
  });

  it.each([
    ["retries", { retries: -1 }],
    ["a non-integer retries", { retries: 1.5 }],
    ["timeoutMs", { timeoutMs: 0 }],
    ["a non-integer timeoutMs", { timeoutMs: 12.5 }],
    ["backoffMs", { backoffMs: -5 }],
    ["maxBackoffMs", { maxBackoffMs: -1 }],
  ])("rejects %s that is out of range", (_label, overrides) => {
    expect(() =>
      normalizeA2AAgentConfig(baseConfig(overrides as Partial<A2AAgentConfig>))
    ).toThrow(A2AValidationError);
  });

  it("blocks a private or loopback host by default", () => {
    expect(() =>
      normalizeA2AAgentConfig({ name: "local", url: "http://127.0.0.1:9000" })
    ).toThrow(A2AValidationError);
    expect(() =>
      normalizeA2AAgentConfig({ name: "local", url: "http://localhost:9000" })
    ).toThrow(A2AValidationError);
    expect(() =>
      normalizeA2AAgentConfig({ name: "internal", url: "http://10.0.0.5" })
    ).toThrow(A2AValidationError);
  });

  it("allows a private host only when explicitly opted in", () => {
    const normalized = normalizeA2AAgentConfig(
      { name: "local", url: "http://127.0.0.1:9000" },
      { allowPrivateHosts: true }
    );
    expect(normalized.url).toBe("http://127.0.0.1:9000/");
  });
});

describe("a2aResourceDescriptorOf (P2-04)", () => {
  it("defaults the card url to the well-known agent card path", () => {
    const descriptor = a2aResourceDescriptorOf(
      normalizeA2AAgentConfig(baseConfig())
    );
    expect(descriptor.type).toBe("mastra.a2a");
    expect(descriptor.cardUrl).toBe(
      `${PUBLIC_URL}/${A2A_DEFAULT_CARD_PATH}`
    );
    expect(descriptor.cardResolved).toBe(false);
  });

  it("honors an explicit card path", () => {
    const descriptor = a2aResourceDescriptorOf(
      normalizeA2AAgentConfig(baseConfig({ cardPath: "custom/card.json" }))
    );
    expect(descriptor.cardUrl).toBe(`${PUBLIC_URL}/custom/card.json`);
  });

  it("never leaks header or credential reference values", () => {
    const normalized = normalizeA2AAgentConfig(
      baseConfig({
        headers: { Authorization: "Bearer super-secret-token" },
        credentialRef: {
          provider: "vault",
          path: "vault://prod/a2a",
          token: "tok-123",
        },
      })
    );

    const descriptor = a2aResourceDescriptorOf(normalized);
    expect(descriptor).not.toHaveProperty("headers");
    expect(descriptor).not.toHaveProperty("credentialRef");

    const serialised = JSON.stringify(descriptor);
    expect(serialised).not.toContain("super-secret-token");
    expect(serialised).not.toContain("vault://prod/a2a");
    expect(serialised).not.toContain("tok-123");
  });

  it("projects the resolved card onto the descriptor when present", () => {
    const card = a2aAgentCardFromJson({
      name: "Resolved Agent",
      description: "from the card",
      capabilities: { streaming: true },
      skills: [{ id: "s1", name: "Lookup", tags: ["search"] }],
    });
    const descriptor = a2aResourceDescriptorOf(
      normalizeA2AAgentConfig(baseConfig()),
      card
    );
    expect(descriptor).toMatchObject({
      name: "Resolved Agent",
      description: "from the card",
      cardResolved: true,
      capabilities: { streaming: true },
      skills: [{ id: "s1", name: "Lookup", tags: ["search"] }],
    });
  });
});

describe("a2aAgentConfigFromParameters (P2-04)", () => {
  it("reads the url aliases and falls back to the node id for the name", () => {
    const config = a2aAgentConfigFromParameters(
      { agentUrl: PUBLIC_URL },
      "a2a-node"
    );
    expect(config.name).toBe("a2a-node");
    expect(config.url).toBe(PUBLIC_URL);
  });

  it("reads the agent id alias and explicit name", () => {
    const config = a2aAgentConfigFromParameters(
      {
        url: PUBLIC_URL,
        a2aAgentId: "agent-9",
        name: "Named Agent",
        protocolVersion: "1.0",
        retries: 1,
        timeoutMs: 250,
      },
      "a2a-node"
    );
    expect(config).toMatchObject({
      id: "agent-9",
      name: "Named Agent",
      protocolVersion: "1.0",
      retries: 1,
      timeoutMs: 250,
    });
  });
});

describe("mergeA2AAgentConfig (P2-04)", () => {
  it("overrides scalars and deep-merges metadata", () => {
    const merged = mergeA2AAgentConfig(
      baseConfig({ metadata: { a: 1, keep: true } }),
      { name: "override", metadata: { b: 2 } }
    );
    expect(merged.name).toBe("override");
    expect(merged.metadata).toEqual({ a: 1, keep: true, b: 2 });
  });
});

describe("a2aAgentCardFromJson (P2-04)", () => {
  it("parses a full agent card", () => {
    const card = a2aAgentCardFromJson({
      name: "Remote",
      description: "does things",
      url: PUBLIC_URL,
      version: "1.2.3",
      protocolVersion: "1.0",
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text"],
      defaultOutputModes: ["text", "data"],
      skills: [
        { id: "s1", name: "Search", tags: ["web"], examples: ["find x"] },
      ],
      metadata: { region: "eu" },
    });

    expect(card).toMatchObject({
      name: "Remote",
      description: "does things",
      url: PUBLIC_URL,
      version: "1.2.3",
      protocolVersion: "1.0",
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text"],
      defaultOutputModes: ["text", "data"],
      skills: [{ id: "s1", name: "Search", tags: ["web"], examples: ["find x"] }],
      metadata: { region: "eu" },
    });
  });

  it.each([
    ["null", null],
    ["a string", "card"],
    ["an array", []],
    ["an object without a name", { description: "x" }],
    ["an empty name", { name: "  " }],
  ])("rejects %s with A2AValidationError", (_label, value) => {
    expect(() => a2aAgentCardFromJson(value)).toThrow(A2AValidationError);
  });
});

describe("a2aMessageOf (P2-04)", () => {
  it("builds a text message from a string", () => {
    expect(a2aMessageOf("hello")).toEqual({
      role: "user",
      parts: [{ kind: "text", text: "hello" }],
    });
  });

  it("defaults the role to user and parses text, data and file parts", () => {
    const message = a2aMessageOf({
      parts: [
        { kind: "text", text: "count" },
        { kind: "data", data: { n: 1 } },
        { kind: "file", file: { name: "a.txt", mimeType: "text/plain" } },
      ],
      messageId: "m1",
      taskId: "t1",
      contextId: "c1",
      metadata: { trace: "abc" },
    });

    expect(message).toMatchObject({
      role: "user",
      messageId: "m1",
      taskId: "t1",
      contextId: "c1",
      metadata: { trace: "abc" },
    });
    expect(message.parts).toEqual([
      { kind: "text", text: "count" },
      { kind: "data", data: { n: 1 } },
      { kind: "file", file: { name: "a.txt", mimeType: "text/plain" } },
    ]);
  });

  it("keeps an explicit agent role", () => {
    const message = a2aMessageOf(
      { role: "agent", parts: [{ kind: "text", text: "hi" }] },
      "user"
    );
    expect(message.role).toBe("agent");
  });

  it.each([
    ["empty text", ""],
    ["a non-object", 42],
    ["an object without parts", {}],
    ["an object with no usable parts", { parts: [{ kind: "unknown" }] }],
  ])("rejects %s with A2AValidationError", (_label, value) => {
    expect(() => a2aMessageOf(value as never)).toThrow(A2AValidationError);
  });
});

describe("a2aTaskFromJson (P2-04)", () => {
  it("parses a task with artifacts and history", () => {
    const task = a2aTaskFromJson({
      id: "task-1",
      contextId: "ctx-1",
      status: { state: "completed", timestamp: "2024-01-01T00:00:00Z" },
      artifacts: [
        {
          artifactId: "art-1",
          name: "result",
          parts: [{ kind: "text", text: "done" }],
        },
      ],
      history: [
        { role: "agent", parts: [{ kind: "text", text: "working" }] },
      ],
    });

    expect(task).toMatchObject({
      id: "task-1",
      contextId: "ctx-1",
      status: { state: "completed", timestamp: "2024-01-01T00:00:00Z" },
    });
    expect(task.artifacts).toHaveLength(1);
    expect(task.artifacts?.[0]).toMatchObject({
      artifactId: "art-1",
      name: "result",
    });
    expect(task.history).toHaveLength(1);
    expect(task.history?.[0].role).toBe("agent");
  });

  it("maps an unknown state to 'unknown'", () => {
    const task = a2aTaskFromJson({
      id: "task-2",
      status: { state: "teleported" },
    });
    expect(task.status.state).toBe("unknown");
  });

  it.each([
    ["null", null],
    ["an object without an id", { status: { state: "completed" } }],
    ["an empty id", { id: "  ", status: { state: "completed" } }],
  ])("rejects %s with A2AValidationError", (_label, value) => {
    expect(() => a2aTaskFromJson(value)).toThrow(A2AValidationError);
  });
});
