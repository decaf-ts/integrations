import { McpManager } from "../../../src/mcp/McpManager";
import { McpError, isMcpError } from "../../../src/mcp/errors";
import { StaticCredentialResolver, stdioConfig } from "./fixtures/helpers";

const SECRET = "sk_live_mcp_9f8e7d6c5b4a";

describe("MCP credential template resolution", () => {
  let manager: McpManager | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  it("resolves a ${credential:TOKEN} reference into stdio env and redacts it from errors", async () => {
    const resolver = new StaticCredentialResolver({ TOKEN: SECRET });
    manager = new McpManager({ resolver });

    await manager.addServer(
      stdioConfig("creds", { env: { TOKEN: "${credential:TOKEN}" } })
    );
    expect(resolver.requested).toContain("TOKEN");

    const observed = await manager.callTool("creds", "get_env", {
      key: "TOKEN",
    });
    expect((observed.content[0] as { text?: string }).text).toBe(SECRET);

    let failure: unknown;
    try {
      await manager.callTool("creds", "fail_with_env", { key: "TOKEN" });
    } catch (error) {
      failure = error;
    }
    expect(isMcpError(failure)).toBe(true);
    const mcpFailure = failure as McpError;
    expect(mcpFailure.mcpCode).toBe("MCP_SERVER_ERROR");
    expect(mcpFailure.message).toContain("[redacted]");
    expect(mcpFailure.message).not.toContain(SECRET);
  });

  it("keeps successful tool content verbatim while redacting an isError result", async () => {
    const resolver = new StaticCredentialResolver({ TOKEN: SECRET });
    manager = new McpManager({ resolver });
    await manager.addServer(
      stdioConfig("creds", { env: { TOKEN: "${credential:TOKEN}" } })
    );

    const success = await manager.callTool("creds", "get_env", {
      key: "TOKEN",
    });
    expect((success.content[0] as { text?: string }).text).toBe(SECRET);

    const flagged = await manager.callTool("creds", "fail_is_error", {
      key: "TOKEN",
    });
    expect(flagged.isError).toBe(true);
    const text = (flagged.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(SECRET);
  });

  it("fails closed with MCP_CONFIGURATION_ERROR when a reference has no resolver", async () => {
    manager = new McpManager();

    let failure: unknown;
    try {
      await manager.addServer(
        stdioConfig("norefs", { env: { TOKEN: "${credential:TOKEN}" } })
      );
    } catch (error) {
      failure = error;
    }

    expect(isMcpError(failure)).toBe(true);
    expect((failure as McpError).mcpCode).toBe("MCP_CONFIGURATION_ERROR");
    expect(manager.getServer("norefs")?.status.state).toBe("failed");
  });
});
