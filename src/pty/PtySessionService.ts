import { randomUUID } from "node:crypto";
import { PtyError, PtyValidationError } from "./errors";
import { createShellPtyBackend, DEFAULT_SHELL_PTY_TYPE } from "./session";
import type {
  PtyBackend,
  PtyBackendSession,
  PtyOwnerId,
  PtyReadRequest,
  PtyReadResult,
  PtyScreenSnapshot,
  PtySendRequest,
  PtySendResult,
  PtySessionId,
  PtySessionSnapshot,
  PtySignal,
  PtySignalResult,
  PtySpawnRequest,
  PtySpawnResult,
} from "./types";

interface SessionRecord {
  readonly id: PtySessionId;
  readonly owner: PtyOwnerId;
  readonly name: string | undefined;
  readonly type: string;
  readonly session: PtyBackendSession;
  closing: Promise<void> | undefined;
}

function assertOwner(owner: unknown): PtyOwnerId {
  if (typeof owner !== "string" || owner.trim().length === 0) {
    throw new PtyValidationError("pty owner must be a non-empty string");
  }
  return owner;
}

/**
 * Owner-scoped registry for persistent PTY sessions.
 *
 * Backends own terminal mechanics; this service owns ids, publication, owner
 * isolation, reconnect snapshots, and awaited cleanup. Every operation is
 * scoped to an exact owner, and a foreign session id is indistinguishable from
 * an unknown one to the caller.
 */
export class PtySessionService {
  private readonly backends = new Map<string, PtyBackend>();
  private readonly sessions = new Map<PtySessionId, SessionRecord>();
  private nextId = 0;
  private disposed = false;

  constructor(defaultBackend?: PtyBackend) {
    if (defaultBackend !== undefined) this.registerBackend(defaultBackend);
  }

  /** Register one backend type for this registry. */
  registerBackend(backend: PtyBackend): () => void {
    if (this.disposed) {
      throw new PtyError("pty service is disposed", "PTY_SESSION_CLOSED", 409);
    }
    if (
      !backend ||
      typeof backend.type !== "string" ||
      backend.type.length === 0
    ) {
      throw new PtyValidationError("pty backend type must be non-empty");
    }
    if (this.backends.has(backend.type)) {
      throw new PtyError(
        `a pty backend named "${backend.type}" is already registered`,
        "PTY_INVALID",
        409
      );
    }
    this.backends.set(backend.type, backend);
    return () => {
      if (this.backends.get(backend.type) === backend) {
        this.backends.delete(backend.type);
      }
    };
  }

  /** List registered backend types in registration order. */
  listBackends(): string[] {
    return [...this.backends.keys()];
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new PtyError("pty service is disposed", "PTY_SESSION_CLOSED", 409);
    }
  }

  private selectBackend(type: string | undefined): PtyBackend {
    if (this.backends.size === 0) {
      // A registry created without an explicit backend stays usable: the
      // portable local shell backend is the safe default.
      this.registerBackend(createShellPtyBackend());
    }
    if (type === undefined) {
      return (
        this.backends.get(DEFAULT_SHELL_PTY_TYPE) ??
        (this.backends.values().next().value as PtyBackend)
      );
    }
    const backend = this.backends.get(type);
    if (backend === undefined) {
      throw new PtyError(
        `no pty backend registered for "${type}"`,
        "PTY_NO_BACKEND",
        404
      );
    }
    return backend;
  }

  /**
   * Create and publish one owner-scoped session after backend setup succeeds.
   */
  async spawn(
    owner: PtyOwnerId,
    request: PtySpawnRequest = {}
  ): Promise<PtySpawnResult> {
    this.assertActive();
    const scoped = assertOwner(owner);
    request.signal?.throwIfAborted();
    const backend = this.selectBackend(request.type);
    const id = `pty-${++this.nextId}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    let session: PtyBackendSession;
    try {
      session = await backend.spawn({
        ...request,
        sessionId: id,
        owner: scoped,
      });
    } catch (error) {
      if (request.signal?.aborted) throw request.signal.reason;
      throw error;
    }
    request.signal?.throwIfAborted();
    if (this.disposed) {
      await session.close("pty service disposed").catch(() => {});
      throw new PtyError("pty service is disposed", "PTY_SESSION_CLOSED", 409);
    }
    const record: SessionRecord = {
      id,
      owner: scoped,
      name: request.name,
      type: backend.type,
      session,
      closing: undefined,
    };
    this.sessions.set(id, record);
    return { ...this.snapshotRecord(record), motd: session.motd };
  }

  /** Whether an exact owner has a published session. */
  hasOwnerActivity(owner: PtyOwnerId): boolean {
    const scoped = assertOwner(owner);
    for (const record of this.sessions.values()) {
      if (record.owner === scoped) return true;
    }
    return false;
  }

  /** List fresh snapshots for exactly one owner. */
  list(owner: PtyOwnerId): PtySessionSnapshot[] {
    const scoped = assertOwner(owner);
    const visible: PtySessionSnapshot[] = [];
    for (const record of this.sessions.values()) {
      if (record.owner === scoped) visible.push(this.snapshotRecord(record));
    }
    return visible;
  }

  /** Read one snapshot for an owned session. */
  snapshot(owner: PtyOwnerId, id: PtySessionId): PtySessionSnapshot {
    return this.snapshotRecord(this.expectOwned(owner, id));
  }

  /** Write raw bytes to an owned session. */
  async write(
    owner: PtyOwnerId,
    id: PtySessionId,
    text: string
  ): Promise<void> {
    return this.expectOwned(owner, id).session.write(text);
  }

  /** Start one interactive send on an owned session. */
  async send(
    owner: PtyOwnerId,
    id: PtySessionId,
    request: PtySendRequest
  ): Promise<PtySendResult> {
    return this.expectOwned(owner, id).session.send(request);
  }

  /** Read one newest-relative page from an owned session. */
  read(
    owner: PtyOwnerId,
    id: PtySessionId,
    request: PtyReadRequest = {}
  ): PtyReadResult {
    return this.expectOwned(owner, id).session.read(request);
  }

  /** Render the current screen for reconnect/screen recovery. */
  screen(owner: PtyOwnerId, id: PtySessionId): PtyScreenSnapshot {
    return this.expectOwned(owner, id).session.screen();
  }

  /** Explicit reconnect alias returning the same screen snapshot. */
  reconnect(owner: PtyOwnerId, id: PtySessionId): PtyScreenSnapshot {
    return this.screen(owner, id);
  }

  /** Deliver a signal to an owned session's foreground process group. */
  async signal(
    owner: PtyOwnerId,
    id: PtySessionId,
    signal: PtySignal
  ): Promise<PtySignalResult> {
    return this.expectOwned(owner, id).session.signal(signal);
  }

  /** Resize an owned session's emulated screen. */
  resize(
    owner: PtyOwnerId,
    id: PtySessionId,
    cols: number,
    rows: number
  ): void {
    this.expectOwned(owner, id).session.resize(cols, rows);
  }

  /**
   * Close one owned session and remove it only after quiescent cleanup.
   *
   * @returns true for a newly closed session, false when the same close is
   * already in flight.
   */
  async kill(
    owner: PtyOwnerId,
    id: PtySessionId,
    reason = "model request"
  ): Promise<boolean> {
    const record = this.expectOwned(owner, id);
    if (record.closing !== undefined) {
      await record.closing;
      return false;
    }
    const closing = record.session.close(reason);
    record.closing = closing;
    try {
      await closing;
      this.sessions.delete(id);
      return true;
    } catch (error) {
      record.closing = undefined;
      throw error;
    }
  }

  /** Close every session owned by one owner. */
  async killAll(owner: PtyOwnerId, reason = "owner cleanup"): Promise<number> {
    const scoped = assertOwner(owner);
    const owned = [...this.sessions.values()].filter(
      (record) => record.owner === scoped
    );
    let killed = 0;
    for (const record of owned) {
      try {
        if (await this.kill(scoped, record.id, reason)) killed += 1;
      } catch {
        // Cleanup stays best-effort per session; dispose/killAll report the
        // count that actually closed.
      }
    }
    return killed;
  }

  /** Close every session and clear all backend registrations. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const records = [...this.sessions.values()];
    const failures: unknown[] = [];
    for (const record of records) {
      const closing = record.closing ?? record.session.close("pty service disposed");
      record.closing = closing;
      try {
        await closing;
        this.sessions.delete(record.id);
      } catch (error) {
        failures.push(error);
      }
    }
    this.backends.clear();
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `failed to close ${failures.length} pty session(s)`
      );
    }
  }

  private snapshotRecord(record: SessionRecord): PtySessionSnapshot {
    return {
      sessionId: record.id,
      ...(record.name !== undefined ? { name: record.name } : {}),
      type: record.type,
      ...(record.session.pid !== undefined ? { pid: record.session.pid } : {}),
      status: record.session.status(),
    };
  }

  private expectOwned(owner: PtyOwnerId, id: PtySessionId): SessionRecord {
    const scoped = assertOwner(owner);
    if (typeof id !== "string" || id.length === 0) {
      throw new PtyValidationError("pty session id must be non-empty");
    }
    const record = this.sessions.get(id);
    if (record === undefined || record.owner !== scoped) {
      throw new PtyError(
        `unknown pty session ${id}`,
        record === undefined ? "PTY_NO_SESSION" : "PTY_FOREIGN_SESSION",
        404
      );
    }
    return record;
  }
}
