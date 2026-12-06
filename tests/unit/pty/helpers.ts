/**
 * Small polling/error helpers shared by the persistent PTY unit suite.
 *
 * Every wait is deadlined so a regression fails with a useful message instead
 * of a fixed sleep either masking or racing the terminal stream.
 */

export const POSIX = process.platform !== "win32";

export const delay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Poll a synchronous or asynchronous predicate until it is truthy. */
export async function pollUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 8000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${description}`
      );
    }
    await delay(intervalMs);
  }
}

/** Capture the value thrown (or rejected) by `fn`; fails when nothing throws. */
export async function captureError(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to fail, but it succeeded");
}

/** True while a process id still resolves through signal 0. */
export function isProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
