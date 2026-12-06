import { readFile } from "node:fs/promises";
import { LspService, LspStdioProvider } from "../../../src/lsp";
import {
  createWorkspace,
  fixtureConfig,
  isAlive,
  waitForDeath,
  waitForFile,
  type TempWorkspace,
} from "./fixtures/helpers";

describe("LspStdioProvider clean teardown", () => {
  let workspace: TempWorkspace;

  beforeEach(async () => {
    workspace = await createWorkspace();
  });

  afterEach(async () => {
    await workspace.dispose();
  });

  it("records the fixture exit and leaves no lingering child process", async () => {
    const config = fixtureConfig(workspace);
    const provider = new LspStdioProvider(config);
    const service = new LspService();
    service.registerProvider(provider);

    try {
      await service.query({
        operation: "goToDefinition",
        filePath: "subject.ts",
        position: { line: 0, character: 0 },
        workspaceRoot: workspace.workspaceRoot,
      });

      const pid = Number((await waitForFile(workspace.pidFile)).trim());
      expect(Number.isInteger(pid)).toBe(true);
      expect(isAlive(pid)).toBe(true);

      const budget =
        (config.shutdownTimeoutMs ?? 2_000) +
        (config.killGraceMs ?? 500) +
        2_000;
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

      const exitLog = await readFile(workspace.exitFile, "utf8");
      expect(exitLog).toContain("EXIT");
    } finally {
      await service.dispose();
    }
  });
});
