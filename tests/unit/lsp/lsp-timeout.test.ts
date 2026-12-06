import {
  LspService,
  LspStdioProvider,
  isLspError,
  type LspError,
} from "../../../src/lsp";
import {
  createWorkspace,
  fixtureConfig,
  isAlive,
  waitForDeath,
  waitForFile,
  type TempWorkspace,
} from "./fixtures/helpers";

describe("LspStdioProvider structured request timeout", () => {
  let workspace: TempWorkspace;

  beforeEach(async () => {
    workspace = await createWorkspace();
  });

  afterEach(async () => {
    await workspace.dispose();
  });

  it("rejects textDocument/* held open with LSP_TIMEOUT and still tears down", async () => {
    const config = fixtureConfig(workspace, {
      requestTimeoutMs: 250,
      startupTimeoutMs: 5_000,
      shutdownTimeoutMs: 500,
      killGraceMs: 200,
      env: { LSP_FIXTURE_HANG: "1" },
    });
    const provider = new LspStdioProvider(config);
    const service = new LspService();
    service.registerProvider(provider);

    try {
      let failure: unknown;
      try {
        await service.query({
          operation: "hover",
          filePath: "subject.ts",
          position: { line: 0, character: 0 },
          workspaceRoot: workspace.workspaceRoot,
        });
      } catch (error) {
        failure = error;
      }

      expect(isLspError(failure)).toBe(true);
      expect((failure as LspError).lspCode).toBe("LSP_TIMEOUT");

      const pid = Number((await waitForFile(workspace.pidFile)).trim());
      expect(Number.isInteger(pid)).toBe(true);

      const budget = config.shutdownTimeoutMs + config.killGraceMs + 2_000;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), budget);
        timer.unref?.();
      });
      const disposed = provider.dispose().then(() => "disposed" as const);
      const outcome = await Promise.race([disposed, timeout]);
      if (timer) clearTimeout(timer);
      expect(outcome).toBe("disposed");

      expect(await waitForDeath(pid)).toBe(true);
      expect(isAlive(pid)).toBe(false);
      expect(await waitForFile(workspace.exitFile)).toContain("EXIT");
    } finally {
      await service.dispose();
    }
  });
});
