import path from "node:path";
import { LspService, LspStdioProvider } from "../../../src/lsp";
import {
  forceKill,
  isAlive,
  startParent,
  waitForDeath,
  waitForPidFile,
  withTimeout,
  type RunningParent,
} from "../../helpers/process-tree";
import {
  createWorkspace,
  fixtureConfig,
  LSP_FIXTURE,
  type TempWorkspace,
} from "./fixtures/helpers";

const describeProcessGroup =
  process.platform === "win32" ? describe.skip : describe;

const PARENT_SCENARIOS: Array<{
  name: string;
  signal?: NodeJS.Signals;
}> = [
  { name: "parent exits without close" },
  { name: "parent receives SIGINT without close", signal: "SIGINT" },
  { name: "parent receives SIGTERM without close", signal: "SIGTERM" },
];

describeProcessGroup("LSP stdio process tree", () => {
  let workspace: TempWorkspace;

  beforeEach(async () => {
    workspace = await createWorkspace();
  });

  afterEach(async () => {
    await workspace.dispose();
  });

  it("kills the server and its grandchild on provider dispose", async () => {
    const grandchildPidFile = path.join(
      workspace.base,
      "fixture.grandchild.pid"
    );
    const config = fixtureConfig(workspace, {
      killGraceMs: 200,
      env: { LSP_FIXTURE_GRANDCHILD_PID_FILE: grandchildPidFile },
    });
    const provider = new LspStdioProvider(config);
    const service = new LspService();
    service.registerProvider(provider);
    let serverPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      await service.query({
        operation: "hover",
        filePath: "subject.ts",
        position: { line: 0, character: 0 },
        workspaceRoot: workspace.workspaceRoot,
      });
      serverPid = await waitForPidFile(workspace.pidFile);
      grandchildPid = await waitForPidFile(grandchildPidFile);
      expect(isAlive(serverPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await provider.dispose();

      expect(await waitForDeath(serverPid)).toBe(true);
      expect(await waitForDeath(grandchildPid)).toBe(true);
    } finally {
      await service.dispose().catch(() => undefined);
      await forceKill(serverPid);
      await forceKill(grandchildPid);
    }
  }, 15_000);

  for (const scenario of PARENT_SCENARIOS) {
    it(`kills the server and its grandchild when the ${scenario.name}`, async () => {
      const pidFile = path.join(workspace.base, "fixture.pid");
      const grandchildPidFile = path.join(
        workspace.base,
        "fixture.grandchild.pid"
      );
      const parent: RunningParent = await startParent("lsp", {
        PARENT_SERVER_SCRIPT: LSP_FIXTURE,
        PARENT_SERVER_PID_FILE: pidFile,
        PARENT_GRANDCHILD_PID_FILE: grandchildPidFile,
        PARENT_CWD: workspace.workspaceRoot,
        LSP_FIXTURE_PID_FILE: pidFile,
        LSP_FIXTURE_GRANDCHILD_PID_FILE: grandchildPidFile,
      });
      let serverPid: number | undefined;
      let grandchildPid: number | undefined;
      try {
        serverPid = await waitForPidFile(pidFile);
        grandchildPid = await waitForPidFile(grandchildPidFile);
        expect(isAlive(serverPid)).toBe(true);
        expect(isAlive(grandchildPid)).toBe(true);

        if (scenario.signal) {
          parent.child.kill(scenario.signal);
        } else {
          parent.child.send({ action: "exit" });
        }
        const exit = await withTimeout(
          parent.exit,
          5_000,
          `${scenario.name} parent exit`
        );
        if (scenario.signal) {
          const expectedCode = scenario.signal === "SIGINT" ? 130 : 143;
          expect(
            exit.signal === scenario.signal || exit.code === expectedCode
          ).toBe(true);
        } else {
          expect(exit.code).toBe(0);
        }

        expect(await waitForDeath(serverPid)).toBe(true);
        expect(await waitForDeath(grandchildPid)).toBe(true);
      } finally {
        if (
          parent.child.exitCode === null &&
          parent.child.signalCode === null
        ) {
          parent.child.kill("SIGKILL");
        }
        await forceKill(serverPid);
        await forceKill(grandchildPid);
      }
    }, 15_000);
  }
});
