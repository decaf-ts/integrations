import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path to the parent-process fixture script. */
export const PARENT_FIXTURE = path.resolve(
  HERE,
  "../fixtures/process-tree-parent.cjs"
);

export interface ParentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunningParent {
  child: ChildProcess;
  exit: Promise<ParentExit>;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForDeath(
  pid: number,
  timeoutMs = 5_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(25);
  }
  return !isAlive(pid);
}

export async function forceKill(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export async function waitForPidFile(
  filePath: string,
  timeoutMs = 5_000
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const pid = Number((await readFile(filePath, "utf8")).trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch (error) {
      lastError = error;
    }
    await delay(10);
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`timed out waiting for pid file ${filePath}`);
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return (await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${label}`)),
          timeoutMs
        );
        timer.unref?.();
      }),
    ])) as T;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function startParent(
  mode: "mcp" | "lsp",
  env: Record<string, string>
): Promise<RunningParent> {
  const child = spawn(process.execPath, [PARENT_FIXTURE], {
    env: { ...process.env, PARENT_MODE: mode, ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let diagnostics = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    diagnostics += chunk.toString();
  });
  const exit = new Promise<ParentExit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `parent (${mode}) did not report ready; stderr=${diagnostics}`
        )
      );
    }, 5_000);
    timer.unref?.();
    child.on("message", (message: unknown) => {
      const record = message as { type?: unknown } | null;
      if (record && record.type === "ready") {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `parent (${mode}) exited before ready (code ${String(
            code
          )}, signal ${String(signal)}); stderr=${diagnostics}`
        )
      );
    });
  });
  await ready;
  return { child, exit };
}
