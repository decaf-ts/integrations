/**
 * @module integrations/tests/unit/a2a/client
 * @summary Unit coverage for the P2-04 `A2AClient` wire contract against a
 * stubbed `fetch`: card discovery, message/send, tasks/get, tasks/cancel,
 * JSON-RPC errors, transport failures, retries, timeout, abort, and the
 * fail-closed unbound-transport path.
 */
import { describe, it, expect } from "@jest/globals";
import {
  A2AClient,
  A2AAgentError,
  A2ABindingError,
  A2ATransportError,
  type A2AAgentConfig,
} from "../../../src/a2a";

const PUBLIC_URL = "https://agent.example.com";

function baseConfig(
  overrides: Partial<A2AAgentConfig> = {}
): A2AAgentConfig {
  return {
    name: "remote-agent",
    url: PUBLIC_URL,
    retries: 0,
    backoffMs: 0,
    ...overrides,
  };
}

/** A minimal `Response`-shaped object the client reads (`status` + `text`). */
function httpResponse(status: number, body?: unknown): Response {
  const text = body === undefined ? "" : JSON.stringify(body);
  return {
    status,
    text: async () => text,
  } as unknown as Response;
}

interface FetchCall {
  url: string;
  init: RequestInit;
  body?: Record<string, unknown>;
}

interface FetchStub {
  fetch: typeof fetch;
  calls: FetchCall[];
}

/** Builds a recording `fetch` stub with a per-call response handler. */
function stubFetch(
  handler: (call: FetchCall, attempt: number) => Response | Promise<Response>
): FetchStub {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const call: FetchCall = {
      url: String(input),
      init: init ?? {},
      ...(body ? { body } : {}),
    };
    calls.push(call);
    return handler(call, calls.length);
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
}

describe("A2AClient.resolveAgentCard (P2-04)", () => {
  it("GETs the well-known card and parses it", async () => {
    const stub = stubFetch(() =>
      httpResponse(200, {
        name: "Remote Agent",
        description: "does remote things",
        capabilities: { streaming: true },
      })
    );
    const client = new A2AClient({ fetch: stub.fetch });

    const card = await client.resolveAgentCard(baseConfig());

    expect(card.name).toBe("Remote Agent");
    expect(card.capabilities).toEqual({ streaming: true });
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].url).toBe(
      `${PUBLIC_URL}/.well-known/agent-card.json`
    );
    expect(stub.calls[0].init.method).toBe("GET");
  });
});

describe("A2AClient.sendMessage (P2-04)", () => {
  it("posts a message/send JSON-RPC request and returns a task", async () => {
    const stub = stubFetch((call) => {
      expect(call.body).toMatchObject({
        jsonrpc: "2.0",
        method: "message/send",
        params: {
          message: { role: "user", parts: [{ kind: "text", text: "hello" }] },
        },
      });
      return httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: {
          id: "task-1",
          status: { state: "completed" },
          artifacts: [{ artifactId: "a1", parts: [{ kind: "text", text: "ok" }] }],
        },
      });
    });
    const client = new A2AClient({ fetch: stub.fetch });

    const result = await client.sendMessage(baseConfig(), "hello");

    expect(result.task?.id).toBe("task-1");
    expect(result.task?.status.state).toBe("completed");
    expect(result.message).toBeUndefined();
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].url).toBe(`${PUBLIC_URL}/`);
    expect(stub.calls[0].init.method).toBe("POST");
    expect(
      (stub.calls[0].init.headers as Record<string, string>)["content-type"]
    ).toBe("application/json");
  });

  it("returns a message result from message/send", async () => {
    const stub = stubFetch((call) =>
      httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: { role: "agent", parts: [{ kind: "text", text: "pong" }] },
      })
    );
    const client = new A2AClient({ fetch: stub.fetch });

    const result = await client.sendMessage(baseConfig(), "ping");

    expect(result.task).toBeUndefined();
    expect(result.message?.parts).toEqual([{ kind: "text", text: "pong" }]);
  });

  it("fails when message/send returns neither a task nor a message", async () => {
    const stub = stubFetch((call) =>
      httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: { unexpected: true },
      })
    );
    const client = new A2AClient({ fetch: stub.fetch });

    await expect(client.sendMessage(baseConfig(), "hello")).rejects.toBeInstanceOf(
      A2AAgentError
    );
  });
});

describe("A2AClient.getTask and cancelTask (P2-04)", () => {
  it("posts tasks/get", async () => {
    const stub = stubFetch((call) => {
      expect(call.body).toMatchObject({
        method: "tasks/get",
        params: { id: "task-7" },
      });
      return httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: { id: "task-7", status: { state: "working" } },
      });
    });
    const client = new A2AClient({ fetch: stub.fetch });

    const task = await client.getTask(baseConfig(), "task-7");

    expect(task.id).toBe("task-7");
    expect(task.status.state).toBe("working");
    expect(stub.calls[0].body?.method).toBe("tasks/get");
  });

  it("posts tasks/cancel", async () => {
    const stub = stubFetch((call) => {
      expect(call.body).toMatchObject({
        method: "tasks/cancel",
        params: { id: "task-8" },
      });
      return httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: { id: "task-8", status: { state: "canceled" } },
      });
    });
    const client = new A2AClient({ fetch: stub.fetch });

    const task = await client.cancelTask(baseConfig(), "task-8");

    expect(task.id).toBe("task-8");
    expect(task.status.state).toBe("canceled");
  });

  it.each([
    ["getTask", (client: A2AClient) => client.getTask(baseConfig(), "  ")],
    ["cancelTask", (client: A2AClient) => client.cancelTask(baseConfig(), "")],
  ])("%s rejects an empty task id before any request", async (_label, run) => {
    const stub = stubFetch(() => httpResponse(200, {}));
    const client = new A2AClient({ fetch: stub.fetch });
    await expect(run(client)).rejects.toMatchObject({ name: "A2AValidationError" });
    expect(stub.calls).toHaveLength(0);
  });
});

describe("A2AClient error contract (P2-04)", () => {
  it("maps a JSON-RPC error object to A2AAgentError with the rpcCode", async () => {
    const stub = stubFetch((call) =>
      httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        error: { code: -32601, message: "method not found" },
      })
    );
    const client = new A2AClient({ fetch: stub.fetch });

    try {
      await client.sendMessage(baseConfig(), "hello");
      throw new Error("expected sendMessage to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(A2AAgentError);
      expect((error as A2AAgentError).rpcCode).toBe(-32601);
    }
  });

  it("maps a non-2xx response to A2ATransportError with the status", async () => {
    const stub = stubFetch(() => httpResponse(400));
    const client = new A2AClient({ fetch: stub.fetch });

    try {
      await client.resolveAgentCard(baseConfig());
      throw new Error("expected resolveAgentCard to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(A2ATransportError);
      expect((error as A2ATransportError).status).toBe(400);
    }
  });

  it("maps a network failure to A2ATransportError", async () => {
    const stub = stubFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const client = new A2AClient({ fetch: stub.fetch });

    await expect(client.sendMessage(baseConfig(), "hello")).rejects.toBeInstanceOf(
      A2ATransportError
    );
  });

  it("maps a timeout to A2ATransportError", async () => {
    const stub: FetchStub = {
      calls: [],
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted"))
          );
        })) as unknown as typeof fetch,
    };
    const client = new A2AClient({ fetch: stub.fetch });

    await expect(
      client.resolveAgentCard(baseConfig({ timeoutMs: 20 }))
    ).rejects.toBeInstanceOf(A2ATransportError);
  });

  it("retries a retryable 5xx response before succeeding", async () => {
    const stub = stubFetch((call, attempt) => {
      if (attempt === 1) return httpResponse(503);
      return httpResponse(200, {
        jsonrpc: "2.0",
        id: call.body?.id,
        result: { id: "task-retry", status: { state: "completed" } },
      });
    });
    const client = new A2AClient({ fetch: stub.fetch });

    const result = await client.sendMessage(
      baseConfig({ retries: 1, backoffMs: 0 }),
      "hello"
    );

    expect(result.task?.id).toBe("task-retry");
    expect(stub.calls).toHaveLength(2);
  });

  it("fails closed with A2ABindingError when no transport is bound", async () => {
    const originalFetch = globalThis.fetch;
    try {
      delete (globalThis as { fetch?: unknown }).fetch;
      const client = new A2AClient();
      await expect(
        client.resolveAgentCard(baseConfig())
      ).rejects.toBeInstanceOf(A2ABindingError);
    } finally {
      (globalThis as { fetch?: unknown }).fetch = originalFetch;
    }
  });

  it("honours an abort signal mid-flight", async () => {
    const stub: FetchStub = {
      calls: [],
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted"))
          );
        })) as unknown as typeof fetch,
    };
    const client = new A2AClient({ fetch: stub.fetch });
    const controller = new AbortController();

    const pending = client.sendMessage(baseConfig(), "hello", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);

    try {
      await pending;
      throw new Error("expected sendMessage to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(A2ATransportError);
      expect((error as A2ATransportError).status).toBe(499);
    }
  });

  it("rejects immediately when the abort signal is already aborted", async () => {
    const stub = stubFetch(() => httpResponse(200, { name: "never" }));
    const client = new A2AClient({ fetch: stub.fetch });
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.resolveAgentCard(baseConfig(), { signal: controller.signal })
    ).rejects.toBeInstanceOf(A2ATransportError);
    expect(stub.calls).toHaveLength(0);
  });
});
