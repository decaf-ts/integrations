import { McpManager } from "../../../src/mcp/McpManager";
import { McpError, isMcpError } from "../../../src/mcp/errors";
import type { McpHttpServerConfig } from "../../../src/mcp/types";
import { startHttpFixture } from "./fixtures/http-fixture";

function httpConfig(url: string): McpHttpServerConfig {
  return {
    transport: "streamable-http",
    serverName: "web",
    url,
    startupTimeoutMs: 15_000,
    toolCallTimeoutMs: 15_000,
    closeTimeoutMs: 5_000,
  };
}

describe("MCP manager enable / disable / restart", () => {
  let manager: McpManager | undefined;
  let fixture: Awaited<ReturnType<typeof startHttpFixture>> | undefined;

  beforeEach(async () => {
    fixture = await startHttpFixture({ fixtureId: "web", sseToolsCall: false });
    manager = new McpManager();
    await manager.addServer(httpConfig(fixture.url));
  });

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
    await fixture?.close();
    fixture = undefined;
  });

  it("withdraws tools on disable, reconnects on enable, and re-initializes on restart", async () => {
    expect(fixture!.initializeCount).toBe(1);
    expect(manager!.listTools().length).toBeGreaterThan(0);

    const disabled = await manager!.disableServer("web");
    expect(disabled.enabled).toBe(false);
    expect(disabled.status.state).toBe("disabled");
    expect(manager!.listTools()).toHaveLength(0);

    let failure: unknown;
    try {
      await manager!.callTool("web", "echo", { text: "blocked" });
    } catch (error) {
      failure = error;
    }
    expect(isMcpError(failure)).toBe(true);
    expect((failure as McpError).mcpCode).toBe("MCP_SERVER_DISABLED");

    const enabled = await manager!.enableServer("web");
    expect(enabled.enabled).toBe(true);
    expect(enabled.status.state).toBe("connected");
    expect(fixture!.initializeCount).toBe(2);
    expect(
      manager!.listTools().some((tool) => tool.publicName === "mcp__web__echo")
    ).toBe(true);
    const enabledResult = await manager!.callTool("web", "echo", {
      text: "re-enabled",
    });
    expect((enabledResult.content[0] as { text?: string }).text).toContain(
      "re-enabled"
    );

    const restarted = await manager!.restartServer("web");
    expect(restarted.status.state).toBe("connected");
    expect(fixture!.initializeCount).toBe(3);
    expect(manager!.getTool("mcp__web__echo")).toBeDefined();
    const restartedResult = await manager!.callTool("web", "echo", {
      text: "after-restart",
    });
    expect((restartedResult.content[0] as { text?: string }).text).toContain(
      "after-restart"
    );
  });
});
