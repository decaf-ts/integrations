import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";

/**
 * @description Process groups spawned by this parent that must die with it
 */
const trackedGroups = new Set<number>();
const PARENT_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
];
let lifecycleInstalled = false;

function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * @description Sends a signal to a spawned process group on POSIX or kills the
 * whole tree with `taskkill /T /F` on Windows
 * @summary Falls back to killing only the direct child when the process group
 * is no longer reachable. Termination stays idempotent.
 * @param {number | undefined} pid - Root pid of the process group.
 * @param {NodeJS.Signals} signal - Signal sent to the group on POSIX.
 * @param {Pick<ChildProcess, "kill">} [child] - Direct child used as fallback.
 * @function signalProcessTree
 * @memberOf module:integrations
 */
export function signalProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  child?: Pick<ChildProcess, "kill">
): void {
  if (pid === undefined || pid <= 0) return;
  if (isWindows()) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child?.kill(signal);
    } catch {
      // The group may already be gone; termination stays idempotent.
    }
  }
}

function processGroupAlive(pid: number): boolean {
  if (isWindows()) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killTrackedGroups(signal: NodeJS.Signals): void {
  for (const pid of [...trackedGroups]) signalProcessTree(pid, signal);
}

function installLifecycle(): void {
  if (lifecycleInstalled) return;
  lifecycleInstalled = true;
  process.on("exit", () => killTrackedGroups("SIGKILL"));
  for (const signal of PARENT_SIGNALS) {
    const handler = (): void => {
      killTrackedGroups("SIGKILL");
      // Do not swallow the parent's own signal handling: when no other
      // listener owns this signal, restore the default termination behavior.
      if (process.listenerCount(signal) > 1) return;
      process.removeListener(signal, handler);
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(1);
      }
    };
    process.on(signal, handler);
  }
}

function trackProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  trackedGroups.add(pid);
  installLifecycle();
  const release = (): void => {
    trackedGroups.delete(pid);
  };
  child.once("exit", release);
  child.once("error", release);
}

/**
 * @description Spawns a child as the leader of its own process group on
 * non-Windows platforms
 * @summary The detached group no longer receives the terminal's Ctrl+C, so
 * the group is tracked and killed when the parent process exits or receives
 * SIGINT/SIGTERM/SIGHUP. On Windows the child is hidden and killed through
 * `taskkill /T /F` by {@link signalProcessTree}.
 * @param {string} command - Program to spawn.
 * @param {readonly string[]} args - Program arguments.
 * @param {SpawnOptions} options - Spawn options; `detached` and `windowsHide`
 * are enforced by the helper.
 * @returns {ChildProcess} The spawned child process.
 * @function spawnProcessTree
 * @memberOf module:integrations
 */
export function spawnProcessTree(
  command: string,
  args: readonly string[],
  options: SpawnOptions
): ChildProcess {
  const child = spawn(command, args as string[], {
    ...options,
    detached: !isWindows(),
    windowsHide: true,
  });
  trackProcessTree(child);
  return child;
}

/**
 * @description Terminates a process tree: SIGTERM to the group, then SIGKILL
 * after the grace period if any group member remains
 * @summary On Windows `signalProcessTree` already force-kills the whole tree
 * through `taskkill /T /F`.
 * @param {number | undefined} pid - Root pid of the process group.
 * @param {Pick<ChildProcess, "kill" | "once" | "removeListener"> | undefined} child - Direct child process.
 * @param {number} graceMs - Delay before escalating to SIGKILL.
 * @function terminateProcessTree
 * @memberOf module:integrations
 */
export function terminateProcessTree(
  pid: number | undefined,
  child:
    | Pick<ChildProcess, "kill" | "once" | "removeListener">
    | undefined,
  graceMs: number
): void {
  if (pid === undefined || pid <= 0) return;
  signalProcessTree(pid, "SIGTERM", child);
  if (isWindows()) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExit = (): void => {
    if (!processGroupAlive(pid) && timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  child?.once("exit", onExit);
  if (!processGroupAlive(pid)) return;
  timer = setTimeout(() => {
    timer = undefined;
    child?.removeListener("exit", onExit);
    if (processGroupAlive(pid)) signalProcessTree(pid, "SIGKILL", child);
  }, graceMs);
  timer.unref?.();
}
