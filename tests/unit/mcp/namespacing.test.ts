import {
  MCP_TOOL_PREFIX,
  assertServerName,
  publicToolName,
} from "../../../src/mcp/names";
import { McpManager } from "../../../src/mcp/McpManager";
import { McpError, isMcpError } from "../../../src/mcp/errors";
import { stdioConfig } from "./fixtures/helpers";

describe("MCP public name collision handling", () => {
  let manager: McpManager | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  it("gives same-named tools on different servers distinct public names and payloads", async () => {
    manager = new McpManager();
    await manager.addServer(
      stdioConfig("alpha", { env: { MCP_FIXTURE_ID: "alpha" } })
    );
    await manager.addServer(
      stdioConfig("beta", { env: { MCP_FIXTURE_ID: "beta" } })
    );

    const alphaTool = manager.getTool("mcp__alpha__echo");
    const betaTool = manager.getTool("mcp__beta__echo");
    expect(alphaTool).toBeDefined();
    expect(betaTool).toBeDefined();
    expect(alphaTool!.publicName).not.toBe(betaTool!.publicName);

    const alphaResult = await manager.callTool("alpha", "echo", {
      text: "one",
    });
    const betaResult = await manager.callTool("beta", "echo", { text: "two" });
    const alphaText = (alphaResult.content[0] as { text?: string }).text ?? "";
    const betaText = (betaResult.content[0] as { text?: string }).text ?? "";

    expect(alphaText).toContain("alpha:");
    expect(alphaText).toContain("one");
    expect(betaText).toContain("beta:");
    expect(betaText).toContain("two");
  });
});

describe("publicToolName identity hashing", () => {
  it("keeps clean in-budget names verbatim", () => {
    const name = publicToolName("echo", "search");
    expect(name).toBe("mcp__echo__search");
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it("appends a 12-hex hash when normalization changes the identity", () => {
    const normalized = publicToolName("echo", "search.web");
    expect(normalized).toMatch(/^mcp__echo__search_web_[0-9a-f]{12}$/);
    expect(normalized).not.toBe(publicToolName("echo", "search_web"));
  });

  it("truncates to 64 characters and appends a hash for long raw names", () => {
    const name = publicToolName("echo", "x".repeat(120));
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/_[0-9a-f]{12}$/);
  });

  it("never collapses distinct identities into one public name", () => {
    expect(publicToolName("srv", "a.b")).not.toBe(
      publicToolName("srv", "a b")
    );

    const prefix = "y".repeat(60);
    expect(publicToolName("srv", `${prefix}1`)).not.toBe(
      publicToolName("srv", `${prefix}2`)
    );
  });

  it("validates server names against the transport-safe pattern", () => {
    expect(assertServerName("echo-1_A")).toBe("echo-1_A");

    for (const bad of ["", "has space", "a".repeat(33)]) {
      let failure: unknown;
      try {
        assertServerName(bad);
      } catch (error) {
        failure = error;
      }
      expect(isMcpError(failure)).toBe(true);
      expect((failure as McpError).mcpCode).toBe("MCP_CONFIGURATION_ERROR");
    }
  });

  it("exposes the model-facing prefix", () => {
    expect(MCP_TOOL_PREFIX).toBe("mcp__");
  });
});
