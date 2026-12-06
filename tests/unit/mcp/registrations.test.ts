import { McpManager } from "../../../src/mcp/McpManager";
import type { McpHttpServerConfig } from "../../../src/mcp/types";
import { startHttpFixture } from "./fixtures/http-fixture";
import { stdioConfig } from "./fixtures/helpers";

function httpConfig(
  url: string,
  serverName = "web"
): McpHttpServerConfig {
  return {
    transport: "streamable-http",
    serverName,
    url,
    startupTimeoutMs: 15_000,
    toolCallTimeoutMs: 15_000,
    closeTimeoutMs: 5_000,
  };
}

describe("MCP manager stdio registration", () => {
  let manager: McpManager | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  it("spawns a stdio server, namespaces its tools and calls one", async () => {
    manager = new McpManager();
    const view = await manager.addServer(
      stdioConfig("echo", { env: { MCP_FIXTURE_ID: "echo" } })
    );

    expect(view.name).toBe("echo");
    expect(view.transport).toBe("stdio");
    expect(view.status.state).toBe("connected");

    const echo = manager
      .listTools()
      .find((tool) => tool.publicName === "mcp__echo__echo");
    expect(echo).toBeDefined();
    expect(echo?.serverName).toBe("echo");
    expect(echo?.rawName).toBe("echo");
    expect(echo?.inputSchema).toMatchObject({ type: "object" });

    const result = await manager.callTool("echo", "echo", { text: "hi" });
    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("echo:");
    expect(text).toContain("hi");
  });

  it("lists and reads resources from the fixture", async () => {
    manager = new McpManager();
    await manager.addServer(stdioConfig("echo"));

    const resources = await manager.listResources("echo");
    expect(resources.map((entry) => entry.uri)).toContain("mem://hello");

    const read = await manager.readResource("echo", "mem://hello");
    expect(read.contents[0]).toMatchObject({
      uri: "mem://hello",
      mimeType: "text/plain",
      text: "resource:mem://hello",
    });
  });
});

describe("MCP manager Streamable HTTP registration", () => {
  let manager: McpManager | undefined;
  let fixture: Awaited<ReturnType<typeof startHttpFixture>> | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
    await fixture?.close();
    fixture = undefined;
  });

  it("decodes an SSE tools/call response and echoes the session id", async () => {
    fixture = await startHttpFixture({ fixtureId: "web", sseToolsCall: true });
    manager = new McpManager();

    const view = await manager.addServer(httpConfig(fixture.url));
    expect(view.status.state).toBe("connected");
    expect(
      manager.listTools().some((tool) => tool.publicName === "mcp__web__echo")
    ).toBe(true);

    const result = await manager.callTool("web", "echo", { text: "over-sse" });
    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("web:");
    expect(text).toContain("over-sse");

    expect(fixture.initializeCount).toBe(1);
    expect(fixture.sessionId).toBeDefined();
    expect(fixture.lastToolsCallHadSession).toBe(true);
  });

  it("decodes a JSON tools/call response", async () => {
    fixture = await startHttpFixture({ fixtureId: "web", sseToolsCall: false });
    manager = new McpManager();

    await manager.addServer(httpConfig(fixture.url));
    const result = await manager.callTool("web", "echo", {
      text: "over-json",
    });
    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("over-json");
  });
});
