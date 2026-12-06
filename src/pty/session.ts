import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { PtyError, PtySpawnError, PtyValidationError } from "./errors";
import {
  AnsiScreen,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  DEFAULT_SCREEN_SCROLLBACK,
} from "./screen";
import {
  BoundedLineBuffer,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_SCROLLBACK_LINES,
  DEFAULT_SCROLLBACK_MAX_BYTES,
} from "./retention";
import type {
  PtyBackend,
  PtyBackendSession,
  PtyBackendSpawnSpec,
  PtyReadRequest,
  PtyReadResult,
  PtyScreenSnapshot,
  PtySendRequest,
  PtySendResult,
  PtySessionStatus,
  PtySignal,
  PtySignalResult,
  PtyWaitReason,
} from "./types";

/** Default TERM-to-KILL cleanup grace in milliseconds. */
export const DEFAULT_PTY_GRACE_MS = 2_000;
/** Default absolute bound for one send in milliseconds. */
export const DEFAULT_PTY_SEND_TIMEOUT_MS = 30_000;
/** Default readiness polling interval in milliseconds. */
export const DEFAULT_PTY_POLL_INTERVAL_MS = 25;
/** Default silence duration that settles a send as inferred idle. */
export const DEFAULT_PTY_IDLE_SILENCE_MS = 250;
/** Default backend registry type for the local shell backend. */
export const DEFAULT_SHELL_PTY_TYPE = "shell";

const DEFAULT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
];

const ESCALATION_SAFETY_MARGIN_MS = 1_000;

function positiveInteger(
  value: unknown,
  name: string,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new PtyValidationError(
      `pty ${name} must be a positive integer, got ${String(value)}`
    );
  }
  return value as number;
}

function scrubbedEnvironment(explicit?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set(DEFAULT_ENV_ALLOWLIST.map((key) => key.toUpperCase()));
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (allowed.has(key.toUpperCase())) result[key] = value;
  }
  return explicit ? { ...result, ...explicit } : result;
}

function defaultShellArgv(): string[] {
  if (process.platform === "win32") {
    return [process.env.COMSPEC || "cmd.exe"];
  }
  return ["/bin/bash", "--noprofile", "--norc", "-i"];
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

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error("pty send aborted");
  error.name = "AbortError";
  return error;
}

interface ResolvedSessionConfig {
  rows: number;
  cols: number;
  scrollbackLines: number;
  scrollbackMaxBytes: number;
  maxReadBytes: number;
  pollIntervalMs: number;
  idleSilenceMs: number;
  timeoutMs: number;
  graceMs: number;
}

/**
 * Pipe-backed persistent interactive session.
 *
 * A dedicated process is spawned once and kept alive; input is written to its
 * stdin and stdout/stderr are streamed into both a bounded raw scrollback and a
 * rendered ANSI screen. This is the portable fallback that keeps the seam usable
 * where a native PTY module is unavailable, while preserving the observable
 * contract (persistent state, ordered input/output, reconnect snapshot, clean
 * process-group kill, owner isolation).
 */
export class LocalPtySession implements PtyBackendSession {
  readonly pid: number | undefined;
  private readonly config: ResolvedSessionConfig;
  private readonly raw: BoundedLineBuffer;
  private readonly emulator: AnsiScreen;
  private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private readonly child: ChildProcess | undefined;
  private readonly readyPromise: Promise<void>;
  private statusValue: PtySessionStatus = { kind: "running" };
  private sequenceValue = 0;
  private lastOutputAt = Date.now();
  private settled = false;
  private closing = false;
  private closed = false;
  private sending = false;
  private spawnFailure: unknown;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private closePromise: Promise<void> | undefined;
  private readonly doneResolvers: {
    promise: Promise<void>;
    resolve: () => void;
  };

  constructor(
    spec: PtyBackendSpawnSpec,
    spawnFn: typeof spawn = spawn
  ) {
    this.config = {
      rows: positiveInteger(spec.rows, "rows", DEFAULT_PTY_ROWS),
      cols: positiveInteger(spec.cols, "cols", DEFAULT_PTY_COLS),
      scrollbackLines: positiveInteger(
        spec.scrollbackLines,
        "scrollbackLines",
        DEFAULT_SCROLLBACK_LINES
      ),
      scrollbackMaxBytes: positiveInteger(
        spec.scrollbackMaxBytes,
        "scrollbackMaxBytes",
        DEFAULT_SCROLLBACK_MAX_BYTES
      ),
      maxReadBytes: positiveInteger(
        spec.maxReadBytes,
        "maxReadBytes",
        DEFAULT_MAX_READ_BYTES
      ),
      pollIntervalMs: positiveInteger(
        spec.pollIntervalMs,
        "pollIntervalMs",
        DEFAULT_PTY_POLL_INTERVAL_MS
      ),
      idleSilenceMs: positiveInteger(
        spec.idleSilenceMs,
        "idleSilenceMs",
        DEFAULT_PTY_IDLE_SILENCE_MS
      ),
      timeoutMs: positiveInteger(
        spec.timeoutMs,
        "timeoutMs",
        DEFAULT_PTY_SEND_TIMEOUT_MS
      ),
      graceMs: positiveInteger(spec.graceMs, "graceMs", DEFAULT_PTY_GRACE_MS),
    };
    this.raw = new BoundedLineBuffer(
      this.config.scrollbackMaxBytes,
      this.config.scrollbackLines
    );
    this.emulator = new AnsiScreen(
      this.config.cols,
      this.config.rows,
      DEFAULT_SCREEN_SCROLLBACK
    );

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    this.doneResolvers = { promise: donePromise, resolve: resolveDone };

    const argv =
      spec.argv && spec.argv.length > 0 ? [...spec.argv] : defaultShellArgv();
    if (!argv.every((item) => typeof item === "string")) {
      throw new PtyValidationError("pty argv must be an array of strings");
    }
    const [program, ...args] = argv;
    if (!program || program.trim().length === 0) {
      throw new PtyValidationError("pty argv[0] must be a program name");
    }
    const cwd = resolve(spec.cwd ?? process.cwd());
    const env = scrubbedEnvironment(spec.env);

    let child: ChildProcess;
    try {
      child = spawnFn(program, args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.child = undefined;
      this.pid = undefined;
      this.spawnFailure = error;
      this.settled = true;
      this.closed = true;
      this.readyPromise = Promise.reject(
        new PtySpawnError(
          spec.sessionId,
          `failed to start pty program ${JSON.stringify(program)}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      );
      this.readyPromise.catch(() => {});
      resolveDone();
      return;
    }

    this.child = child;
    this.pid = child.pid;
    this.readyPromise = new Promise<void>((resolvePromise, rejectPromise) => {
      child.once("spawn", () => resolvePromise());
      child.once("error", (error) => {
        this.spawnFailure = error;
        this.settled = true;
        this.closed = true;
        this.statusValue = { kind: "exited", exitCode: null, signal: null };
        rejectPromise(
          new PtySpawnError(
            spec.sessionId,
            `failed to start pty program ${JSON.stringify(program)}: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        );
        resolveDone();
      });
    });
    this.readyPromise.catch(() => {});

    child.stdout?.on("data", (chunk: Buffer | string) => this.ingest(chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => this.ingest(chunk));
    child.once("close", (code, signal) => this.onExit(code, signal));
    child.once("error", () => {
      // Spawn failures are surfaced through ready(); later errors settle the
      // session through close.
      if (this.closed) return;
      this.settled = true;
      this.closed = true;
      this.statusValue = { kind: "exited", exitCode: null, signal: null };
      this.sequenceValue += 1;
      resolveDone();
    });

    if (spec.signal) {
      if (spec.signal.aborted) {
        void this.close("spawn cancelled");
      } else {
        spec.signal.addEventListener(
          "abort",
          () => void this.close("spawn cancelled"),
          { once: true }
        );
      }
    }
  }

  /** Resolves once the child is confirmed spawned; rejects on startup failure. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** Initial bounded output captured before publication. */
  get motd(): string {
    return this.emulator.text();
  }

  get sequence(): number {
    return this.sequenceValue;
  }

  private ingest(chunk: Buffer | string): void {
    if (this.closed && this.settled) return;
    const text =
      typeof chunk === "string"
        ? chunk
        : this.decoder.decode(chunk, { stream: true });
    this.append(text);
  }

  private append(text: string): void {
    if (text.length === 0) return;
    this.lastOutputAt = Date.now();
    this.raw.append(text);
    this.emulator.write(text);
    this.sequenceValue += 1;
  }

  async write(text: string): Promise<void> {
    if (this.closing || this.statusValue.kind === "exited") {
      throw new PtyError("pty session is not running", "PTY_SESSION_CLOSED", 409);
    }
    if (typeof text !== "string") {
      throw new PtyValidationError("pty write requires a string");
    }
    const stdin = this.child?.stdin;
    if (!stdin) {
      throw new PtyError("pty session has no writable stdin", "PTY_SESSION_CLOSED", 409);
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      stdin.write(text, (error?: Error | null) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  }

  async send(request: PtySendRequest): Promise<PtySendResult> {
    if (this.sending) {
      throw new PtyError(
        "pty session already has an active send",
        "PTY_SEND_ACTIVE",
        409
      );
    }
    if (this.closing) {
      throw new PtyError("pty session is closing", "PTY_SESSION_CLOSED", 409);
    }
    if (request.signal?.aborted) throw abortError(request.signal.reason);
    this.sending = true;
    const startOffset = this.raw.snapshot().length;
    const startedAt = Date.now();
    this.lastOutputAt = startedAt;
    try {
      await this.write(
        `${request.text}${request.submit === false ? "" : "\n"}`
      );
      return await this.waitForSettle(
        startOffset,
        startedAt,
        positiveInteger(request.timeoutMs, "timeoutMs", this.config.timeoutMs),
        request.signal
      );
    } finally {
      this.sending = false;
    }
  }

  private waitForSettle(
    startOffset: number,
    startedAt: number,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<PtySendResult> {
    return new Promise<PtySendResult>((resolvePromise, rejectPromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (waitReason: PtyWaitReason): void => {
        if (finished) return;
        finished = true;
        cleanup();
        const snapshot = this.raw.snapshot();
        const delta =
          snapshot.length >= startOffset ? snapshot.slice(startOffset) : snapshot;
        const truncation =
          this.raw.truncated || snapshot.length < startOffset;
        resolvePromise({
          delta,
          viewport: this.emulator.text(),
          waitReason,
          status: this.statusValue,
          truncated: truncation,
        });
      };
      const fail = (error: unknown): void => {
        if (finished) return;
        finished = true;
        cleanup();
        rejectPromise(error);
      };
      const onAbort = (): void => fail(abortError(signal?.reason));
      signal?.addEventListener("abort", onAbort, { once: true });
      const tick = (): void => {
        if (finished) return;
        if (this.statusValue.kind === "exited") {
          settle("session_exit");
          return;
        }
        const now = Date.now();
        if (now - startedAt >= timeoutMs) {
          settle("timeout");
          return;
        }
        if (now - this.lastOutputAt >= this.config.idleSilenceMs) {
          settle("inferred_idle");
          return;
        }
        timer = setTimeout(tick, this.config.pollIntervalMs);
      };
      timer = setTimeout(tick, this.config.pollIntervalMs);
    });
  }

  read(request?: PtyReadRequest): PtyReadResult {
    return this.raw.read(request ?? {});
  }

  screen(): PtyScreenSnapshot {
    const lines = this.emulator.lines();
    return {
      lines,
      screen: lines.join("\n"),
      totalLines: lines.length,
      sequence: this.sequenceValue,
      status: this.statusValue,
    };
  }

  async signal(signal: PtySignal): Promise<PtySignalResult> {
    if (this.closing) {
      throw new PtyError("pty session is closing", "PTY_SESSION_CLOSED", 409);
    }
    if (!this.pid) {
      throw new PtyError("pty session has no process id", "PTY_SESSION_CLOSED", 409);
    }
    signalProcessGroup(this.pid, signal, this.child);
    return { delivered: true, targetPgid: this.pid };
  }

  resize(cols: number, rows: number): void {
    this.emulator.resize(cols, rows);
    this.sequenceValue += 1;
  }

  status(): PtySessionStatus {
    return this.statusValue;
  }

  private onExit(
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (this.settled) return;
    const remainder = this.decoder.decode();
    this.append(remainder);
    this.exitCode = code;
    this.exitSignal = signal;
    this.settled = true;
    this.closed = true;
    this.statusValue = { kind: "exited", exitCode: code, signal };
    this.sequenceValue += 1;
    this.doneResolvers.resolve();
  }

  close(reason = "model request"): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    if (this.closed || this.spawnFailure !== undefined) {
      this.closePromise = Promise.resolve();
      this.doneResolvers.resolve();
      return this.closePromise;
    }
    this.closePromise = new Promise<void>((resolvePromise, rejectPromise) => {
      const timers: {
        escalation?: ReturnType<typeof setTimeout>;
        safety?: ReturnType<typeof setTimeout>;
      } = {};
      const finish = (): void => {
        if (timers.escalation !== undefined) clearTimeout(timers.escalation);
        if (timers.safety !== undefined) clearTimeout(timers.safety);
        this.doneResolvers.promise.then(resolvePromise);
      };
      const force = (): void => {
        signalProcessGroup(this.pid, "SIGKILL", this.child);
        timers.safety = setTimeout(() => {
          // The child may already be gone; settle from observed state rather
          // than hanging on a missing close notification.
          if (!this.settled) {
            this.settled = true;
            this.closed = true;
            this.statusValue = {
              kind: "exited",
              exitCode: this.exitCode,
              signal: this.exitSignal,
            };
            this.doneResolvers.resolve();
          }
          finish();
        }, ESCALATION_SAFETY_MARGIN_MS);
      };
      try {
        signalProcessGroup(this.pid, "SIGTERM", this.child);
      } catch {
        rejectPromise(
          new PtyError(
            `failed to terminate pty session (${reason})`,
            "PTY_CLEANUP_FAILED",
            500
          )
        );
        return;
      }
      timers.escalation = setTimeout(force, this.config.graceMs);
      this.doneResolvers.promise.then(() => {
        if (timers.escalation !== undefined) clearTimeout(timers.escalation);
        if (timers.safety !== undefined) clearTimeout(timers.safety);
        resolvePromise();
      });
      // If the process had already exited between the guard and here, settle.
      if (this.settled) finish();
    });
    return this.closePromise;
  }
}

/** Local shell backend implementing {@link PtyBackend}. */
export class ShellPtyBackend implements PtyBackend {
  readonly type: string;

  constructor(
    type: string = DEFAULT_SHELL_PTY_TYPE,
    private readonly spawnFn: typeof spawn = spawn
  ) {
    if (typeof type !== "string" || type.trim().length === 0) {
      throw new PtyValidationError("pty backend type must be non-empty");
    }
    this.type = type;
  }

  async spawn(spec: PtyBackendSpawnSpec): Promise<LocalPtySession> {
    const session = new LocalPtySession(spec, this.spawnFn);
    try {
      await session.ready();
      return session;
    } catch (error) {
      await session.close("pty startup failed").catch(() => {});
      throw error;
    }
  }
}

/** Create the portable local shell PTY backend. */
export function createShellPtyBackend(
  type: string = DEFAULT_SHELL_PTY_TYPE,
  spawnFn: typeof spawn = spawn
): ShellPtyBackend {
  return new ShellPtyBackend(type, spawnFn);
}
