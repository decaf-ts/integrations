/**
 * Public types for the persistent PTY seam.
 *
 * The seam is deliberately transport agnostic: a PTY backend owns the
 * mechanics of spawning an interactive program and streaming its output, while
 * {@link PtySessionService} owns identity, owner scoping, reconnect snapshots,
 * and awaited cleanup. This mirrors the terminal plugin contract the harness
 * consumes (`spawn`, `write`, `read`, `screen`, `signal`, `kill`, `list`).
 */

/** Stable identity of the owner allowed to observe and control a session. */
export type PtyOwnerId = string;

/** Registry-minted identity of one persistent session. */
export type PtySessionId = string;

/** Signals accepted by the persistent PTY surface. */
export type PtySignal =
  | "SIGINT"
  | "SIGTERM"
  | "SIGKILL"
  | "SIGTSTP"
  | "SIGHUP";

/** Why a {@link PtySendOperation} returned control to its caller. */
export type PtyWaitReason =
  | "stdin_read"
  | "inferred_idle"
  | "timeout"
  | "session_exit";

/** Top-level program status, independent of a send's wait reason. */
export type PtySessionStatus =
  | { readonly kind: "running" }
  | {
      readonly kind: "exited";
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    };

/** Request to open one owner-scoped persistent session. */
export interface PtySpawnRequest {
  /** Registered backend type; defaults to the backend's `default` marker. */
  type?: string;
  /** Optional owner-local display name. */
  name?: string;
  /** Executable and arguments; `argv[0]` is the program. */
  argv?: readonly string[];
  /** Initial working directory interpreted by the backend. */
  cwd?: string;
  /** Explicit environment layered over the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Initial terminal rows. */
  rows?: number;
  /** Initial terminal columns. */
  cols?: number;
  /** Maximum retained logical scrollback lines. */
  scrollbackLines?: number;
  /** Maximum retained UTF-8 bytes of raw output. */
  scrollbackMaxBytes?: number;
  /** Maximum UTF-8 bytes returned by one read or screen snapshot. */
  maxReadBytes?: number;
  /** Readiness polling interval in milliseconds. */
  pollIntervalMs?: number;
  /** Silence duration that settles a send as `inferred_idle`. */
  idleSilenceMs?: number;
  /** Absolute bound for one send in milliseconds. */
  timeoutMs?: number;
  /** TERM-to-KILL cleanup grace in milliseconds. */
  graceMs?: number;
  /** Cancellation of unpublished backend setup. */
  signal?: AbortSignal;
}

/** Fully identified request handed from the registry to a backend. */
export interface PtyBackendSpawnSpec extends PtySpawnRequest {
  /** Registry-minted session identity. */
  sessionId: PtySessionId;
  /** Exact owner allowed to use the session. */
  owner: PtyOwnerId;
}

/** One line-oriented interaction. */
export interface PtySendRequest {
  /** UTF-8 text to write. */
  text: string;
  /** Whether to append an Enter (`\r`) after {@link text}; defaults to true. */
  submit?: boolean;
  /** Cancellation for the wait; the foreground command is interrupted. */
  signal?: AbortSignal;
  /** Override the backend send timeout. */
  timeoutMs?: number;
}

/** Incremental output consumed from one live send operation. */
export interface PtySendRead {
  /** Output produced since the previous read. */
  delta: string;
  /** Whether unread operation output was dropped by the backend bound. */
  truncated: boolean;
}

/** Settled result for one send. */
export interface PtySendResult {
  /** Raw output produced during the send. */
  delta: string;
  /** Rendered terminal viewport at settlement. */
  viewport: string;
  /** Why the wait returned. */
  waitReason: PtyWaitReason;
  /** Top-level session status observed at settlement. */
  status: PtySessionStatus;
  /** Whether output was dropped from the operation or retained scrollback. */
  truncated: boolean;
}

/** Request for one newest-relative scrollback page. */
export interface PtyReadRequest {
  /** Offset from the newest retained line; defaults to 0. */
  offset?: number;
  /** Requested line count; backend limits still apply. */
  count?: number;
  /** Maximum UTF-8 bytes returned; the newest bytes are kept. */
  maxBytes?: number;
}

/** Bounded scrollback page. */
export interface PtyReadResult {
  /** Retained text in chronological order. */
  text: string;
  /** Number of lines currently retained. */
  totalLines: number;
  /** Inclusive newest-relative offset of the first returned line. */
  lineBegin: number;
  /** Exclusive newest-relative offset after the returned page. */
  lineEnd: number;
  /** Whether older retained output or the requested page exceeded a bound. */
  truncated: boolean;
}

/** Rendered screen snapshot used for reconnect and screen recovery. */
export interface PtyScreenSnapshot {
  /** Rendered logical lines, control sequences already applied. */
  lines: readonly string[];
  /** Rendered screen text (`lines.join("\n")`). */
  screen: string;
  /** Total rendered logical lines retained. */
  totalLines: number;
  /** Monotonic revision advanced by output and state changes. */
  sequence: number;
  /** Top-level session status observed while rendering. */
  status: PtySessionStatus;
}

/** Owner-visible summary of one published session. */
export interface PtySessionSnapshot {
  sessionId: PtySessionId;
  name?: string;
  type: string;
  pid?: number;
  status: PtySessionStatus;
}

/** Successful publication returned by {@link PtySessionService.spawn}. */
export interface PtySpawnResult extends PtySessionSnapshot {
  /** Initial bounded output captured before publication. */
  motd: string;
}

/** Result of delivering a signal to a verified foreground process group. */
export interface PtySignalResult {
  /** True only after the backend delivered the signal. */
  delivered: true;
  /** Process group that received the signal, when the backend can resolve it. */
  targetPgid?: number;
}

/** Backend-owned live session retained by {@link PtySessionService}. */
export interface PtyBackendSession {
  /** Initial bounded output captured before publication. */
  readonly motd: string;
  /** Top-level process id when one exists. */
  readonly pid?: number;
  /** Write raw bytes without waiting for readiness. */
  write(text: string): Promise<void>;
  /** Start one interactive send and settle on readiness, timeout, or exit. */
  send(request: PtySendRequest): Promise<PtySendResult>;
  /** Read one newest-relative page from retained scrollback. */
  read(request?: PtyReadRequest): PtyReadResult;
  /** Render the current screen for reconnect/screen recovery. */
  screen(): PtyScreenSnapshot;
  /** Deliver a signal to the foreground process group. */
  signal(signal: PtySignal): Promise<PtySignalResult>;
  /** Resize the emulated screen. */
  resize(cols: number, rows: number): void;
  /** Observe top-level process status. */
  status(): PtySessionStatus;
  /** Idempotently close the owned process tree and await quiescence. */
  close(reason: string): Promise<void>;
}

/** Replaceable provider for one persistent PTY session type. */
export interface PtyBackend {
  /** Stable type selected by {@link PtySpawnRequest.type}. */
  readonly type: string;
  /** Create an unpublished session or reject after cleaning partial resources. */
  spawn(spec: PtyBackendSpawnSpec): Promise<PtyBackendSession>;
}
