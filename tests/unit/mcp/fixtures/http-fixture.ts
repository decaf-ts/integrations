import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Options for the in-process Streamable HTTP MCP fixture.
 */
export interface HttpFixtureOptions {
  /** Identity echoed by the `echo` tool. Defaults to "web". */
  fixtureId?: string;
  /** Answer `tools/call` with an SSE frame instead of JSON. Defaults to true. */
  sseToolsCall?: boolean;
  /** Treat requests without an `mcp-session-id` after initialize as rejected. */
  requireSession?: boolean;
}

/**
 * Handle exposed to tests. `initializeCount` lets lifecycle tests prove a
 * reconnect or restart re-ran the handshake; `lastToolsCallHadSession` proves
 * the client echoed the session id returned by initialize.
 */
export interface HttpFixtureHandle {
  readonly url: string;
  readonly initializeCount: number;
  readonly sessionId?: string;
  readonly requestCount: number;
  readonly lastToolsCallHadSession: boolean;
  close(): Promise<void>;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, any>;
}

function toolDescriptors(fixtureId: string): Array<Record<string, any>> {
  return [
    {
      name: "echo",
      description: `Echo tool for ${fixtureId}`,
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        additionalProperties: true,
      },
    },
    {
      name: "get_env",
      description: "Return an environment variable",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: true,
      },
    },
    {
      name: "fail_with_env",
      description: "Fail with an environment variable in the error text",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: true,
      },
    },
    {
      name: "fail_is_error",
      description: "Return an isError result leaking an environment variable",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: true,
      },
    },
  ];
}

function responseFor(
  message: JsonRpcMessage,
  fixtureId: string
): Record<string, any> | undefined {
  const id = message.id;
  const method = message.method;
  switch (method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: fixtureId, version: "1.0.0" },
        },
      };
    case "notifications/initialized":
      return undefined;
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: toolDescriptors(fixtureId) },
      };
    case "tools/call": {
      const params = message.params ?? {};
      const name = params.name;
      const args = params.arguments ?? {};
      if (name === "echo") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `${fixtureId}:${JSON.stringify(args)}`,
              },
            ],
          },
        };
      }
      if (name === "get_env") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: process.env[String(args.key)] ?? "" },
            ],
          },
        };
      }
      if (name === "fail_with_env") {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `intentional failure leaking ${
              process.env[String(args.key)] ?? ""
            }`,
          },
        };
      }
      if (name === "fail_is_error") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `isError result leaking ${
                  process.env[String(args.key)] ?? ""
                }`,
              },
            ],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `unknown tool: ${String(name)}` },
      };
    }
    case "resources/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "mem://hello",
              name: "hello",
              mimeType: "text/plain",
            },
          ],
        },
      };
    case "resources/read": {
      const uri = (message.params && message.params.uri) || "mem://hello";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "text/plain", text: `resource:${uri}` }],
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    default:
      if (id !== undefined && id !== null) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not found: ${String(method)}` },
        };
      }
      return undefined;
  }
}

/**
 * Start a real Streamable HTTP MCP fixture on an ephemeral 127.0.0.1 port.
 * JSON responses are used for everything except `tools/call`, which answers
 * with an SSE frame by default so both decoding paths are exercised.
 */
export async function startHttpFixture(
  options: HttpFixtureOptions = {}
): Promise<HttpFixtureHandle> {
  const fixtureId = options.fixtureId ?? "web";
  const sseToolsCall = options.sseToolsCall !== false;
  const requireSession = options.requireSession === true;

  let initializeCount = 0;
  let requestCount = 0;
  let lastToolsCallHadSession = false;
  let sessionId: string | undefined;
  let sessionCounter = 0;
  let initialized = false;

  const server: Server = createServer((request, response) => {
    if (request.method === "DELETE") {
      response.statusCode = 200;
      response.end();
      return;
    }

    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      requestCount += 1;
      const incomingSession = request.headers["mcp-session-id"];
      const hasSession =
        typeof incomingSession === "string" && incomingSession.length > 0;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(body) as JsonRpcMessage;
      } catch {
        response.statusCode = 400;
        response.end("invalid json");
        return;
      }

      if (message.method === "initialize") {
        initializeCount += 1;
        sessionCounter += 1;
        sessionId = `sess-${fixtureId}-${sessionCounter}`;
        initialized = true;
      } else if (message.method === "tools/call") {
        lastToolsCallHadSession = hasSession;
      }

      if (requireSession && initialized && !hasSession && message.method !== "initialize") {
        response.statusCode = 400;
        response.end("missing mcp-session-id");
        return;
      }

      const payload = responseFor(message, fixtureId);
      if (!payload) {
        response.statusCode = 202;
        response.end();
        return;
      }

      if (message.method === "initialize" && sessionId) {
        response.setHeader("mcp-session-id", sessionId);
      }

      if (sseToolsCall && message.method === "tools/call") {
        response.statusCode = 200;
        response.setHeader("content-type", "text/event-stream");
        response.setHeader("cache-control", "no-cache");
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end();
        return;
      }

      response.statusCode = 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(payload));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo | null;
  const port = address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    get initializeCount() {
      return initializeCount;
    },
    get sessionId() {
      return sessionId;
    },
    get requestCount() {
      return requestCount;
    },
    get lastToolsCallHadSession() {
      return lastToolsCallHadSession;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
