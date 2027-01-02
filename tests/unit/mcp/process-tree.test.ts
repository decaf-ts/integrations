import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StdioTransport } from "../../../src/mcp/transport";
import {
  delay,
  forceKill,
  isAlive,
  startParent,
  waitForDeath,
  waitForPidFile,
  withTimeout,
  type RunningParent,
} from "../../helpers/process-tree";
import { STDIO_FIXTURE } from "./fixtures/helpers";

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

describeProcessGroup("MCP stdio process tree", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "integrations-mcp-tree-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("kills the server and its grandchild on close", async () => {
    const pidFile = path.join(dir, "mcp.pid");
    const grandchildPidFile = path.join(dir, "mcp.grandchild.pid");
    const transport = new StdioTransport({
      command: process.execPath,
      args: [STDIO_FIXTURE],
      closeTimeoutMs: 300,
      env: {
        MCP_FIXTURE_PID_FILE: pidFile,
        MCP_FIXTURE_GRANDCHILD_PID_FILE: grandchildPidFile,
      },
    });
    let serverPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      await transport.start();
      serverPid = await waitForPidFile(pidFile);
      grandchildPid = await waitForPidFile(grandchildPidFile);
      expect(isAlive(serverPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await transport.close();

      expect(await waitForDeath(serverPid)).toBe(true);
      expect(await waitForDeath(grandchildPid)).toBe(true);
    } finally {
      await transport.close().catch(() => undefined);
      await forceKill(serverPid);
      await forceKill(grandchildPid);
    }
  }, 15_000);

  for (const scenario of PARENT_SCENARIOS) {
    it(`kills the server and its grandchild when the ${scenario.name}`, async () => {
      const pidFile = path.join(dir, "mcp.pid");
      const grandchildPidFile = path.join(dir, "mcp.grandchild.pid");
      const parent: RunningParent = await startParent("mcp", {
        PARENT_SERVER_SCRIPT: STDIO_FIXTURE,
        PARENT_SERVER_PID_FILE: pidFile,
        PARENT_GRANDCHILD_PID_FILE: grandchildPidFile,
        PARENT_CWD: dir,
        MCP_FIXTURE_PID_FILE: pidFile,
        MCP_FIXTURE_GRANDCHILD_PID_FILE: grandchildPidFile,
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
        await delay(50);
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
