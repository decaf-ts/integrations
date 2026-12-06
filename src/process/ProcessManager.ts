import {
  spawn,
  spawnSync,
  type ChildProcess,
  type StdioOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  ProcessCancelledError,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessValidationError,
} from "./errors";
import { BoundedOutputBuffer } from "./output";
import type {
  ManagedProcessHandle,
  ProcessInfo,
  ProcessOutputSnapshot,
  ProcessOwnerId,
  ProcessResult,
  ProcessSpawnSpec,
} from "./types";

export const DEFAULT_PROCESS_OWNER = "default";
export const DEFAULT_PROCESS_GRACE_MS = 200;
export const DEFAULT_PROCESS_MAX_OUTPUT_BYTES = 1024 * 1024;

const ESCALATION_SAFETY_MARGIN_MS = 1_000;

function assertOwner(owner: unknown): ProcessOwnerId {
  if (typeof owner !== "string" || owner.trim().length === 0) {
    throw new ProcessValidationError(
      "process owner must be a non-empty string"
    );
  }
  return owner;
}

function assertArgv(argv: unknown): string[] {
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((item) => typeof item === "string")
  ) {
    throw new ProcessValidationError(
      "process argv must be a non-empty array of strings"
    );
  }
  const [program] = argv as string[];
  if (!program || program.trim().length === 0) {
    throw new ProcessValidationError("process argv[0] must be a program name");
  }
  return [...(argv as string[])];
}

function positiveInteger(
  value: unknown,
  name: string,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new ProcessValidationError(
      `process ${name} must be a positive integer, got ${String(value)}`
    );
  }
  return value as number;
}

function signalProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
  child: ChildProcess | undefined
): void {
  if (pid === undefined || pid <= 0) return;
  if (process.platform === "win32") {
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

class ManagedProcess implements ManagedProcessHandle {
  readonly id: string = `proc_${randomUUID()}`;
  readonly owner: ProcessOwnerId;
  readonly argv: string[];
  readonly cwd: string;
  readonly stdout: BoundedOutputBuffer;
  readonly stderr: BoundedOutputBuffer;
  readonly startedAt: number = Date.now();
  readonly done: Promise<ProcessResult>;

  private readonly pidValue: number | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly graceMs: number;
  private readonly abortSignal: AbortSignal | undefined;
  private child: ChildProcess | undefined;
  private resolveDone!: (result: ProcessResult) => void;
  private rejectDone!: (error: unknown) => void;
  private settled = false;
  private closed = false;
  private terminationStarted = false;
  private escalationDone = false;
  private timedOut = false;
  private cancelled = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private spawnFailure: unknown;
  private timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private escalationTimer: ReturnType<typeof setTimeout> | undefined;
  private safetyTimer: ReturnType<typeof setTimeout> | undefined;
  private abortHandler: (() => void) | undefined;

  constructor(spec: ProcessSpawnSpec) {
    this.owner = assertOwner(spec.owner ?? DEFAULT_PROCESS_OWNER);
    this.argv = assertArgv(spec.argv);
    this.cwd = resolve(spec.cwd ?? process.cwd());
    this.abortSignal = spec.signal;
    this.graceMs = positiveInteger(spec.graceMs, "graceMs", DEFAULT_PROCESS_GRACE_MS);
    this.timeoutMs =
      spec.timeoutMs === undefined
        ? undefined
        : positiveInteger(spec.timeoutMs, "timeoutMs", 0);
    const maxOutputBytes = positiveInteger(
      spec.maxOutputBytes,
      "maxOutputBytes",
      DEFAULT_PROCESS_MAX_OUTPUT_BYTES
    );
    this.stdout = new BoundedOutputBuffer(maxOutputBytes);
    this.stderr = new BoundedOutputBuffer(maxOutputBytes);

    this.done = new Promise<ProcessResult>((resolvePromise, rejectPromise) => {
      this.resolveDone = resolvePromise;
      this.rejectDone = rejectPromise;
    });
    this.done.catch(() => {
      // Callers observe rejection through this.done; this guard keeps a
      // fire-and-forget handle from becoming an unhandled rejection.
    });

    if (spec.signal?.aborted) {
      this.cancelled = true;
      this.closed = true;
      this.pidValue = undefined;
      queueMicrotask(() => this.finalize());
      return;
    }

    const stdinMode: "ignore" | "pipe" =
      spec.stdin !== undefined && spec.stdin !== "ignore" ? "pipe" : "ignore";
    const stdio: StdioOptions = [stdinMode, "pipe", "pipe"];
    const [program, ...args] = this.argv;

    let child: ChildProcess;
    try {
      child = spawn(program, args, {
        cwd: this.cwd,
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio,
      });
    } catch (error) {
      this.spawnFailure = error;
      this.closed = true;
      this.pidValue = undefined;
      queueMicrotask(() => this.finalize());
      return;
    }

    this.child = child;
    this.pidValue = child.pid;

    child.stdout?.on("data", (chunk: Buffer | string) =>
      this.stdout.append(chunk)
    );
    child.stderr?.on("data", (chunk: Buffer | string) =>
      this.stderr.append(chunk)
    );

    if (stdinMode === "pipe" && typeof spec.stdin === "string") {
      child.stdin?.on("error", () => {
        // Best-effort delivery; the exit outcome remains authoritative.
      });
      child.stdin?.end(spec.stdin);
    }

    child.once("error", (error: Error) => {
      if (this.settled) return;
      this.spawnFailure = error;
      this.closed = true;
      this.maybeFinalize();
    });

    child.once("close", (code, signal) => {
      if (this.settled) return;
      this.closed = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.clearTimer("timeoutTimer");
      this.maybeFinalize();
    });

    if (this.timeoutMs !== undefined) {
      this.timeoutTimer = setTimeout(() => {
        if (this.settled) return;
        this.timedOut = true;
        this.requestTermination("SIGTERM");
      }, this.timeoutMs);
    }

    if (spec.signal) {
      this.abortHandler = () => {
        if (this.settled) return;
        this.cancelled = true;
        this.requestTermination("SIGTERM");
      };
      spec.signal.addEventListener("abort", this.abortHandler, { once: true });
    }
  }

  get pid(): number | undefined {
    return this.pidValue;
  }

  get running(): boolean {
    return !this.settled;
  }

  terminate(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.settled) return;
    this.requestTermination(signal);
  }

  snapshot(): ProcessInfo {
    return {
      id: this.id,
      owner: this.owner,
      pid: this.pidValue,
      argv: this.argv,
      cwd: this.cwd,
      running: this.running,
      startedAt: this.startedAt,
      elapsedMs: Date.now() - this.startedAt,
    };
  }

  output(): ProcessOutputSnapshot {
    return {
      stdout: this.stdout.text,
      stderr: this.stderr.text,
      stdoutTruncated: this.stdout.truncated,
      stderrTruncated: this.stderr.truncated,
      stdoutTotalBytes: this.stdout.totalBytes,
      stderrTotalBytes: this.stderr.totalBytes,
      stdoutRetainedBytes: this.stdout.retainedBytes,
      stderrRetainedBytes: this.stderr.retainedBytes,
    };
  }

  private requestTermination(signal: NodeJS.Signals): void {
    if (this.terminationStarted || this.settled) return;
    this.terminationStarted = true;
    signalProcessGroup(this.pidValue, signal, this.child);

    if (signal === "SIGKILL") {
      this.escalationDone = true;
      this.maybeFinalize();
      return;
    }

    this.escalationTimer = setTimeout(() => {
      this.escalationDone = true;
      signalProcessGroup(this.pidValue, "SIGKILL", this.child);
      this.maybeFinalize();
    }, this.graceMs);

    this.safetyTimer = setTimeout(() => {
      if (this.settled) return;
      this.escalationDone = true;
      this.closed = true;
      this.finalize();
    }, this.graceMs + ESCALATION_SAFETY_MARGIN_MS);
  }

  private maybeFinalize(): void {
    if (this.settled || !this.closed) return;
    if (this.terminationStarted && !this.escalationDone) return;
    this.finalize();
  }

  private finalize(): void {
    if (this.settled) return;
    this.settled = true;
    this.clearTimer("timeoutTimer");
    this.clearTimer("escalationTimer");
    this.clearTimer("safetyTimer");
    if (this.abortHandler !== undefined) {
      this.abortSignal?.removeEventListener("abort", this.abortHandler);
    }
    this.abortHandler = undefined;

    if (this.spawnFailure !== undefined) {
      const detail =
        this.spawnFailure instanceof Error
          ? this.spawnFailure.message
          : String(this.spawnFailure);
      this.rejectDone(
        new ProcessSpawnError(
          this.id,
          `failed to start process ${JSON.stringify(this.argv[0])}: ${detail}`
        )
      );
      return;
    }

    const output = this.output();
    if (this.timedOut) {
      this.rejectDone(
        new ProcessTimeoutError({
          processId: this.id,
          owner: this.owner,
          argv: this.argv,
          cwd: this.cwd,
          timeoutMs: this.timeoutMs ?? 0,
          exitCode: this.exitCode,
          signal: this.exitSignal,
          output,
        })
      );
      return;
    }

    if (this.cancelled) {
      this.rejectDone(
        new ProcessCancelledError({
          processId: this.id,
          owner: this.owner,
          argv: this.argv,
          cwd: this.cwd,
          exitCode: this.exitCode,
          signal: this.exitSignal,
          output,
        })
      );
      return;
    }

    this.resolveDone({
      id: this.id,
      owner: this.owner,
      pid: this.pidValue,
      argv: this.argv,
      cwd: this.cwd,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      durationMs: Date.now() - this.startedAt,
      ...output,
    });
  }

  private clearTimer(
    name: "timeoutTimer" | "escalationTimer" | "safetyTimer"
  ): void {
    const timer = this[name];
    if (timer === undefined) return;
    clearTimeout(timer);
    this[name] = undefined;
  }
}

export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();

  spawn(spec: ProcessSpawnSpec): ManagedProcessHandle {
    const handle = new ManagedProcess(spec);
    this.processes.set(handle.id, handle);
    return handle;
  }

  async run(spec: ProcessSpawnSpec): Promise<ProcessResult> {
    return this.spawn(spec).done;
  }

  owners(): ProcessOwnerId[] {
    return [...new Set([...this.processes.values()].map((p) => p.owner))];
  }

  list(owner: ProcessOwnerId): ProcessInfo[] {
    const scoped = assertOwner(owner);
    return [...this.processes.values()]
      .filter((process) => process.owner === scoped && process.running)
      .map((process) => process.snapshot());
  }

  get(
    owner: ProcessOwnerId,
    processId: string
  ): ManagedProcessHandle | undefined {
    const scoped = assertOwner(owner);
    const process = this.processes.get(processId);
    return process && process.owner === scoped ? process : undefined;
  }

  kill(
    owner: ProcessOwnerId,
    processId: string,
    signal: NodeJS.Signals = "SIGTERM"
  ): boolean {
    const process = this.get(owner, processId);
    if (!process || !process.running) return false;
    process.terminate(signal);
    return true;
  }

  killAll(owner: ProcessOwnerId, signal: NodeJS.Signals = "SIGTERM"): number {
    const scoped = assertOwner(owner);
    let killed = 0;
    for (const process of this.processes.values()) {
      if (process.owner !== scoped || !process.running) continue;
      process.terminate(signal);
      killed += 1;
    }
    return killed;
  }

  async dispose(): Promise<void> {
    const running = [...this.processes.values()].filter((p) => p.running);
    for (const process of running) process.terminate("SIGKILL");
    await Promise.allSettled(running.map((process) => process.done));
    this.processes.clear();
  }
}

export async function runManagedProcess(
  spec: ProcessSpawnSpec
): Promise<ProcessResult> {
  const manager = new ProcessManager();
  try {
    return await manager.run(spec);
  } finally {
    await manager.dispose();
  }
}
