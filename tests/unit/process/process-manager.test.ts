import { ProcessManager } from "../../../src/process";
import type { ManagedProcessHandle } from "../../../src/process";

const POSIX = process.platform !== "win32";
const describeProcessGroup = POSIX ? describe : describe.skip;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const SPAWN_GRANDCHILD_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
  "console.log('GRANDCHILD_PID:' + grandchild.pid);",
  "setInterval(() => {}, 60000);",
].join("\n");

const LONG_LIVED_SCRIPT = "setInterval(() => {}, 60000);";

async function waitForGrandchildPid(
  handle: ManagedProcessHandle,
  timeoutMs = 5000
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = /GRANDCHILD_PID:(\d+)/.exec(handle.stdout.text);
    if (match) return Number(match[1]);
    await delay(10);
  }
  throw new Error(
    `grandchild pid was never reported; stdout=${JSON.stringify(handle.stdout.text)}`
  );
}

function signalResult(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
}

async function waitForGone(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signalResult(pid) === "ESRCH") return;
    await delay(10);
  }
}

async function forceKill(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

describeProcessGroup("ProcessManager process groups", () => {
  it("kills the child and its descendants on terminate", async () => {
    const manager = new ProcessManager();
    let grandchildPid: number | undefined;
    try {
      const handle = manager.spawn({
        argv: [process.execPath, "-e", SPAWN_GRANDCHILD_SCRIPT],
        owner: "alice",
      });
      grandchildPid = await waitForGrandchildPid(handle);
      expect(handle.running).toBe(true);
      expect(signalResult(grandchildPid)).toBeUndefined();

      expect(manager.kill("alice", handle.id)).toBe(true);
      await handle.done.catch(() => undefined);

      await waitForGone(grandchildPid);
      expect(signalResult(grandchildPid)).toBe("ESRCH");
    } finally {
      await manager.dispose().catch(() => undefined);
      await forceKill(grandchildPid);
    }
  });

  it("returns a structured timeout error and kills the process group", async () => {
    const manager = new ProcessManager();
    let grandchildPid: number | undefined;
    try {
      const handle = manager.spawn({
        argv: [process.execPath, "-e", SPAWN_GRANDCHILD_SCRIPT],
        owner: "alice",
        timeoutMs: 2500,
        graceMs: 100,
      });
      grandchildPid = await waitForGrandchildPid(handle);

      let error: unknown;
      await handle.done.then(
        () => {
          throw new Error("expected the process to reject with a timeout");
        },
        (reason: unknown) => {
          error = reason;
        }
      );

      const timeout = error as {
        name?: string;
        code?: number;
        timeoutMs?: number;
        processId?: string;
      };
      expect(timeout.name).toBe("ProcessTimeoutError");
      expect(timeout.code).toBe(504);
      expect(typeof timeout.timeoutMs).toBe("number");
      expect(timeout.processId).toBe(handle.id);

      await waitForGone(grandchildPid);
      expect(signalResult(grandchildPid)).toBe("ESRCH");
    } finally {
      await manager.dispose().catch(() => undefined);
      await forceKill(grandchildPid);
    }
  });

  it("cancels a running child cleanly through an AbortSignal", async () => {
    const manager = new ProcessManager();
    const controller = new AbortController();
    let pid: number | undefined;
    try {
      const handle = manager.spawn({
        argv: [process.execPath, "-e", LONG_LIVED_SCRIPT],
        owner: "alice",
        signal: controller.signal,
        graceMs: 100,
      });
      pid = handle.pid;
      expect(handle.running).toBe(true);
      await delay(150);

      controller.abort();

      let error: unknown;
      await handle.done.then(
        () => {
          throw new Error("expected the process to reject when cancelled");
        },
        (reason: unknown) => {
          error = reason;
        }
      );

      const cancelled = error as { name?: string; code?: number };
      expect(cancelled.name).toBe("ProcessCancelledError");
      expect(cancelled.code).toBe(499);
      expect(handle.running).toBe(false);

      if (pid !== undefined) {
        await waitForGone(pid);
        expect(signalResult(pid)).toBe("ESRCH");
      }
    } finally {
      await manager.dispose().catch(() => undefined);
      await forceKill(pid);
    }
  });
});

describe("ProcessManager owner scoping", () => {
  it("isolates one owner's processes from another owner's", async () => {
    const manager = new ProcessManager();
    let pid: number | undefined;
    try {
      const handle = manager.spawn({
        argv: [process.execPath, "-e", LONG_LIVED_SCRIPT],
        owner: "alice",
      });
      pid = handle.pid;
      expect(handle.running).toBe(true);

      expect(manager.list("bob")).toEqual([]);
      expect(manager.get("bob", handle.id)).toBeUndefined();
      expect(manager.kill("bob", handle.id)).toBe(false);
      expect(handle.running).toBe(true);

      expect(manager.get("alice", handle.id)).toBe(handle);
      expect(manager.list("alice").map((info) => info.id)).toEqual([handle.id]);
      expect(manager.kill("alice", handle.id)).toBe(true);
      await handle.done;
      expect(manager.kill("alice", handle.id)).toBe(false);
    } finally {
      await manager.dispose().catch(() => undefined);
      await forceKill(pid);
    }
  });
});
