import { randomUUID } from "node:crypto";
import { currentTaskLogContext } from "@decaf-ts/core/tasks";
import { JobEventHub } from "./events";
import { JobError } from "./errors";
import { OutputRing } from "./ring";
import type {
  JobAppendOptions,
  JobChannel,
  JobEvent,
  JobEvents,
  JobHandle,
  JobLogSink,
  JobOutcome,
  JobOutputRead,
  JobRead,
  JobRegistryOptions,
  JobSettleCause,
  JobSpec,
  JobStatus,
  JobView,
} from "./types";

interface JobEventChunk {
  at: number;
  text: string;
  channel?: JobChannel;
}

const DEFAULT_MAX_JOBS_PER_OWNER = 10;
const DEFAULT_RETAIN_BYTES = 256 * 1024;
const DEFAULT_SETTLED_RETAIN_BYTES = 16 * 1024;

interface ProducerState {
  progress: string | undefined;
  job: TrackedJob | undefined;
  logSink: JobLogSink | undefined;
  logBuffers: Map<JobChannel, string>;
  logFlushQueue: Promise<void>;
  logFlushScheduled: boolean;
}

interface TrackedJob {
  id: string;
  kind: string;
  label: string;
  owner: string | undefined;
  outputLimitBytes: number | undefined;
  spec: JobSpec;
  cancel: (reason?: string) => void;
  status: JobStatus;
  ring: OutputRing;
  modelCursor: number;
  resultDelivered: boolean;
  state: ProducerState;
  detail: string | undefined;
  exitCode: number | undefined;
  result: string | undefined;
  startedAt: number;
  finishedAt: number | undefined;
  killReason: string | undefined;
  settleCause: JobSettleCause | undefined;
  settling: boolean;
  settled: Promise<void>;
  markSettled: () => void;
  waitResolvers: Set<() => void>;
}

function isTerminal(status: JobStatus): boolean {
  return status === "completed" || status === "killed" || status === "failed";
}

function abortError(): Error {
  const error = new Error("wait aborted");
  error.name = "AbortError";
  return error;
}

/**
 * @description Registry that tracks, buffers and reports background job output and lifecycle state.
 * @summary Starts jobs from {@link JobSpec}s, enforces per-owner concurrency, retains a bounded output ring per job, publishes `registered`/`progress`/`stopping`/`settled`/`removed` and `output` events through {@link JobEvents}, and supports kill/wait/remove/dispose. When a log sink is available the registry mirrors complete output lines into its logger: a job-scoped `spec.logSink` wins over the registry `logSink` option, and the option (or resolver) wins over the ambient task log context; when no sink resolves, raw ring/event/output behavior is unchanged. Per job and per channel, text is buffered at ingress, split only on `\n`, stripped of a trailing `\r`, emitted only for non-empty lines (`info` for stdout and other channels, `error` for stderr) with `{ channel, jobId, kind, label }` metadata, carried across chunk boundaries, and flushed as a remainder at settlement. Sink flushes are scheduled/queued and awaited before a job settles.
 * @param {JobRegistryOptions} [options={}] - Concurrency, retention and default log sink options.
 * @class JobRegistry
 * @example
 * ```typescript
 * import { Logging } from "@decaf-ts/logging";
 * import { JobRegistry, createCommandSpec } from "@decaf-ts/integrations";
 *
 * const registry = new JobRegistry({
 *   logSink: { logger: Logging.get().for("jobs") },
 * });
 *
 * const spec = createCommandSpec({ argv: ["echo", "hello"] });
 * const job = registry.create(spec);
 * const settled = await registry.wait(job.id, 5_000);
 * console.log(settled.status);
 * ```
 */
export class JobRegistry {
  /**
   * @description Read-only subscription surface for job lifecycle and output events.
   */
  readonly events: JobEvents;

  private readonly maxConcurrentJobsPerOwner: number;
  private readonly retainBytes: number;
  private readonly settledRetainBytes: number;
  private readonly logSinkOption:
    | JobLogSink
    | ((spec: JobSpec) => JobLogSink | undefined)
    | undefined;
  private readonly store = new Map<string, TrackedJob>();
  private readonly hub: JobEventHub;
  private disposed = false;

  constructor(options: JobRegistryOptions = {}) {
    this.maxConcurrentJobsPerOwner =
      options.maxConcurrentJobsPerOwner ?? DEFAULT_MAX_JOBS_PER_OWNER;
    this.retainBytes = options.retainBytes ?? DEFAULT_RETAIN_BYTES;
    this.settledRetainBytes =
      options.settledRetainBytes ?? DEFAULT_SETTLED_RETAIN_BYTES;
    this.logSinkOption = options.logSink;
    this.hub = new JobEventHub();
    this.events = {
      subscribe: (filter, listener) => this.hub.subscribe(filter, listener),
    };
  }

  /**
   * @description Creates and starts a background job from a specification.
   * @summary Validates `spec.kind`, `spec.label`, `spec.owner` and `spec.outputLimitBytes`, enforces the per-owner concurrency limit, allocates a unique id, and resolves the job's log sink from `spec.logSink`, then the registry option/resolver, then the ambient task log context. Invokes `spec.run(handle)` to obtain cancel/done hooks and wires settlement. Emits a `registered` event and returns the running {@link JobView}.
   * @param {JobSpec} spec - The job specification to start.
   * @returns {JobView} The view of the newly registered running job.
   * @throws {JobError} When the registry is disposed, spec fields are invalid, or the owner's job limit is reached.
   */
  create(spec: JobSpec): JobView {
    if (this.disposed) {
      throw new JobError("job registry is disposed", "JOB_INVALID");
    }
    if (typeof spec.kind !== "string" || spec.kind.length === 0) {
      throw new JobError(
        "job kind must be a non-empty string",
        "JOB_INVALID"
      );
    }
    if (typeof spec.label !== "string" || spec.label.length === 0) {
      throw new JobError(
        "job label must be a non-empty string",
        "JOB_INVALID"
      );
    }
    if (
      spec.owner !== undefined &&
      (typeof spec.owner !== "string" || spec.owner.trim().length === 0)
    ) {
      throw new JobError(
        "job owner must be a non-empty string",
        "JOB_INVALID"
      );
    }
    if (
      spec.outputLimitBytes !== undefined &&
      (!Number.isSafeInteger(spec.outputLimitBytes) ||
        spec.outputLimitBytes <= 0)
    ) {
      throw new JobError(
        "job outputLimitBytes must be a positive safe integer",
        "JOB_INVALID"
      );
    }

    const owner = spec.owner;
    if (this.activeCount(owner) >= this.maxConcurrentJobsPerOwner) {
      throw new JobError(
        `background job limit reached for this owner (limit: ${this.maxConcurrentJobsPerOwner})`,
        "JOB_LIMIT_REACHED"
      );
    }

    let id: string;
    do {
      id = `${spec.kind}-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    } while (this.store.has(id));

    const ring = new OutputRing();
    const state: ProducerState = {
      progress: undefined,
      job: undefined,
      logSink: spec.logSink ?? this.resolveLogSink(spec),
      logBuffers: new Map(),
      logFlushQueue: Promise.resolve(),
      logFlushScheduled: false,
    };
    const handle: JobHandle = {
      id,
      append: (text, options) =>
        this.appendRing(state, ring, text, options, spec, id),
      updateProgress: (line) => this.updateProgress(state, line),
    };

    const hooks = spec.run(handle);

    let markSettled!: () => void;
    const settled = new Promise<void>((resolvePromise) => {
      markSettled = resolvePromise;
    });
    const job: TrackedJob = {
      id,
      kind: spec.kind,
      label: spec.label,
      owner,
      outputLimitBytes: spec.outputLimitBytes,
      spec,
      cancel: hooks.cancel.bind(hooks),
      status: "running",
      ring,
      modelCursor: 0,
      resultDelivered: false,
      state,
      detail: undefined,
      exitCode: undefined,
      result: undefined,
      startedAt: Date.now(),
      finishedAt: undefined,
      killReason: undefined,
      settleCause: undefined,
      settling: false,
      settled,
      markSettled,
      waitResolvers: new Set(),
    };
    state.job = job;
    this.store.set(id, job);
    this.emit({ type: "registered", job: this.view(job) }, owner);

    const producerDone = hooks.done.then(
      (outcome) => ({ outcome, producerReported: true }),
      (error: unknown) => ({
        outcome: { status: "failed", detail: String(error) } as JobOutcome,
        producerReported: false,
      })
    );
    void producerDone.then(({ outcome, producerReported }) => {
      void this.settle(
        job,
        outcome,
        job.settleCause ?? "producer",
        producerReported
      );
    });

    return this.view(job);
  }

  /**
   * @description Alias for {@link JobRegistry.create} that starts a job from a specification.
   * @param {JobSpec} spec - The job specification to start.
   * @returns {JobView} The view of the newly registered running job.
   */
  start(spec: JobSpec): JobView {
    return this.create(spec);
  }

  /**
   * @description Lists jobs visible to a caller.
   * @summary Returns views of all jobs without an owner plus jobs owned by `caller`, in registration order.
   * @param {string} [caller] - The caller identity used to filter owned jobs.
   * @returns {JobView[]} The visible job views.
   */
  list(caller?: string): JobView[] {
    return [...this.store.values()]
      .filter((job) => job.owner === undefined || job.owner === caller)
      .map((job) => this.view(job));
  }

  /**
   * @description Returns the view for a job after access checks.
   * @param {string} id - The job id.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @returns {JobView} The job view.
   * @throws {JobError} When the job is unknown or owned by another caller.
   */
  get(id: string, caller?: string): JobView {
    return this.view(this.expect(id, caller));
  }

  /**
   * @description Reads a job's unread output chunks, delivery result and view.
   * @summary Reads output from the job's model cursor, marks the terminal result as delivered once, trims settled output retention and returns the combined {@link JobRead}; aliased by {@link JobRegistry.read}.
   * @param {string} id - The job id.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @returns {JobRead} The unread chunks, lossy flag, optional result and job view.
   * @throws {JobError} When the job is unknown or owned by another caller.
   */
  output(id: string, caller?: string): JobRead {
    return this.readJob(this.expect(id, caller));
  }

  /**
   * @description Alias for {@link JobRegistry.output} that reads unread job output.
   * @param {string} id - The job id.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @returns {JobRead} The unread chunks, lossy flag, optional result and job view.
   */
  read(id: string, caller?: string): JobRead {
    return this.output(id, caller);
  }

  /**
   * @description Reads job output starting at an explicit byte offset.
   * @summary Validates `from` as a non-negative safe integer and reads directly from the job's output ring without advancing the model cursor.
   * @param {string} id - The job id.
   * @param {number} from - The non-negative byte offset to read from.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @returns {JobOutputRead} The chunks from `from`, next offset and lossy flag.
   * @throws {JobError} When the job is unknown, owned by another caller, or `from` is invalid.
   */
  readAt(id: string, from: number, caller?: string): JobOutputRead {
    const job = this.expect(id, caller);
    if (!Number.isSafeInteger(from) || from < 0) {
      throw new JobError(
        "output read offset must be a non-negative safe integer",
        "JOB_INVALID"
      );
    }
    return job.ring.readFrom(from);
  }

  /**
   * @description Requests cancellation of a running job.
   * @summary Marks the job `stopping`, records the kill reason and cause, invokes the spec's cancel hook and emits a `stopping` event. Terminal jobs are left untouched and reported as `already-finished`.
   * @param {string} id - The job id.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @param {string} [reason] - Optional human-readable cancellation reason.
   * @returns {"requested" | "already-finished"} Whether cancellation was requested or the job had already finished.
   * @throws {JobError} When the job is unknown or owned by another caller.
   */
  kill(
    id: string,
    caller?: string,
    reason?: string
  ): "requested" | "already-finished" {
    const job = this.expect(id, caller);
    if (isTerminal(job.status)) return "already-finished";
    job.cancel(reason);
    job.status = "stopping";
    if (reason !== undefined) job.killReason = reason;
    job.settleCause = "kill";
    this.emit({ type: "stopping", job: this.view(job) }, job.owner);
    return "requested";
  }

  /**
   * @description Waits until a job settles or the timeout/abort fires.
   * @summary Returns immediately for terminal jobs. Otherwise waits for settlement up to `timeoutMs`, rejecting with an `AbortError` when `signal` aborts. Resolves with the job view after settlement or timeout so callers can inspect the final status.
   * @param {string} id - The job id.
   * @param {number} timeoutMs - Positive wait timeout in milliseconds.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @param {AbortSignal} [signal] - Optional abort signal.
   * @returns {Promise<JobView>} The job view once settled or the timeout elapses.
   * @throws {JobError} When the job is unknown, owned by another caller, or `timeoutMs` is not positive.
   */
  async wait(
    id: string,
    timeoutMs: number,
    caller?: string,
    signal?: AbortSignal
  ): Promise<JobView> {
    const job = this.expect(id, caller);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new JobError(
        "wait timeout must be a positive number of milliseconds",
        "JOB_INVALID"
      );
    }
    if (!isTerminal(job.status)) {
      if (signal?.aborted) throw abortError();
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let done = false;
        const timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
        const onAbort = (): void => {
          if (done) return;
          done = true;
          cleanup();
          rejectPromise(abortError());
        };
        function cleanup(): void {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          job.waitResolvers.delete(finish);
        }
        function finish(): void {
          if (done) return;
          done = true;
          cleanup();
          resolvePromise();
        }
        job.waitResolvers.add(finish);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return this.view(job);
  }

  /**
   * @description Removes a settled job from the registry.
   * @summary Deletes a terminal job from the store and emits a `removed` event. Removing a still-running or stopping job is rejected.
   * @param {string} id - The job id.
   * @param {string} [caller] - The caller identity checked against the job owner.
   * @returns {void}
   * @throws {JobError} When the job is unknown, owned by another caller, or still running.
   */
  remove(id: string, caller?: string): void {
    const job = this.expect(id, caller);
    if (!isTerminal(job.status)) {
      throw new JobError(
        `job ${id} is still ${job.status}; wait for settlement before removing it`,
        "JOB_STILL_RUNNING"
      );
    }
    this.drop([job]);
  }

  /**
   * @description Cancels all active jobs, waits for settlement and removes every job.
   * @summary Marks the registry disposed, requests cancellation of non-terminal jobs with cause `teardown`, converts cancel-hook failures into failed outcomes, awaits every job's settlement (including task log sink flushes) and drops all jobs.
   * @returns {Promise<void>} Resolves once all jobs settled and were removed.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const all = [...this.store.values()];
    for (const job of all) {
      if (isTerminal(job.status)) continue;
      job.settleCause = "teardown";
      try {
        job.cancel("job registry disposed");
        job.status = "stopping";
        this.emit({ type: "stopping", job: this.view(job) }, job.owner);
      } catch (error: unknown) {
        void this.settle(
          job,
          {
            status: "failed",
            detail: `cancel threw during teardown: ${String(error)}`,
          },
          "teardown",
          false
        );
      }
    }
    await Promise.all(all.map((job) => job.settled));
    this.drop(all);
  }

  private activeCount(owner: string | undefined): number {
    let count = 0;
    for (const job of this.store.values()) {
      if (
        job.owner === owner &&
        (job.status === "running" || job.status === "stopping")
      ) {
        count += 1;
      }
    }
    return count;
  }

  private expect(id: string, caller?: string): TrackedJob {
    const job = this.store.get(id);
    if (job === undefined) {
      throw new JobError(`unknown job ${id}`, "JOB_NOT_FOUND");
    }
    this.assertAccess(job, caller);
    return job;
  }

  private assertAccess(job: TrackedJob, caller?: string): void {
    if (job.owner !== undefined && job.owner !== caller) {
      throw new JobError(
        `job ${job.id} belongs to another session`,
        "JOB_FOREIGN_OWNER"
      );
    }
  }

  private view(job: TrackedJob): JobView {
    const view: JobView = {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      startedAt: job.startedAt,
      output: { total: job.ring.total, earliest: job.ring.earliest },
    };
    if (job.owner !== undefined) view.owner = job.owner;
    if (job.outputLimitBytes !== undefined) {
      view.outputLimitBytes = job.outputLimitBytes;
    }
    if (job.state.progress !== undefined) view.progress = job.state.progress;
    if (job.detail !== undefined) view.detail = job.detail;
    if (job.exitCode !== undefined) view.exitCode = job.exitCode;
    if (job.finishedAt !== undefined) view.finishedAt = job.finishedAt;
    return view;
  }

  private emit(event: JobEvent, owner: string | undefined): void {
    this.hub.emit(event, owner);
  }

  private emitOutput(job: TrackedJob, chunk?: JobEventChunk): void {
    const event: JobEvent = { type: "output", id: job.id, total: job.ring.total };
    if (job.owner !== undefined) {
      (event as { owner?: string }).owner = job.owner;
    }
    if (chunk !== undefined) {
      (event as { chunk?: JobEventChunk }).chunk = chunk;
    }
    this.emit(event, job.owner);
  }

  private readJob(job: TrackedJob): JobRead {
    const read = job.ring.readFrom(job.modelCursor);
    job.modelCursor = job.ring.total;
    const result =
      isTerminal(job.status) && !job.resultDelivered ? job.result : undefined;
    if (result !== undefined) job.resultDelivered = true;
    if (isTerminal(job.status)) job.ring.trim(this.settledRetainBytes);
    const output: JobRead = {
      chunks: read.chunks,
      lossy: read.lossy,
      job: this.view(job),
    };
    if (result !== undefined) output.result = result;
    return output;
  }

  /**
   * @description Resolves the fallback log sink for a job using task-aware precedence.
   * @summary The caller applies an explicit `spec.logSink` before invoking this fallback, so a per-job sink always wins. In this fallback a function `JobRegistryOptions.logSink` resolver is called first and used when it returns a sink; otherwise an object `JobRegistryOptions.logSink` is used; then `spec.logSink` is rechecked; finally the ambient task log context is wrapped as a sink (`{ logger, flush }`). Returns `undefined` when no sink is available.
   * @param {JobSpec} spec - The job specification used when resolving a function option.
   * @returns {JobLogSink | undefined} The resolved sink, or `undefined` when none is configured.
   */
  private resolveLogSink(spec: JobSpec): JobLogSink | undefined {
    if (typeof this.logSinkOption === "function") {
      const resolved = this.logSinkOption(spec);
      if (resolved) return resolved;
    } else if (this.logSinkOption) {
      return this.logSinkOption;
    }
    if (spec.logSink) return spec.logSink;
    const ambient = currentTaskLogContext();
    if (!ambient) return undefined;
    const sink: JobLogSink = { logger: ambient.logger };
    if (ambient.flush) {
      const flush = ambient.flush;
      sink.flush = () => flush();
    }
    return sink;
  }

  /**
   * @description Emits one complete output line to a log sink with channel mapping.
   * @summary Logs `stderr` lines through `sink.logger.error` and all other channels through `sink.logger.info`, treating any sink logger failure as non-fatal so job output handling continues.
   * @param {JobLogSink} sink - The sink receiving the line.
   * @param {JobChannel} channel - The producing channel (`stdout`, `stderr` or `log`).
   * @param {string} line - The complete output line without its trailing newline.
   * @param {Record<string, unknown>} meta - Structured metadata (`channel`, `jobId`, `kind`, `label`).
   * @returns {void}
   */
  private emitLogLine(
    sink: JobLogSink,
    channel: JobChannel,
    line: string,
    meta: Record<string, unknown>
  ): void {
    try {
      if (channel === "stderr") {
        sink.logger.error(line, meta);
      } else {
        sink.logger.info(line, meta);
      }
    } catch {
      // task log sinks must not break job output handling
    }
  }

  /**
   * @description Buffers ingress text per channel and emits only complete lines to the log sink.
   * @summary Concatenates `text` onto the channel's partial buffer, splits on `\n`, keeps the trailing remainder buffered for the next chunk, strips a trailing `\r`, skips empty lines and emits each remaining line with `{ channel, jobId, kind, label }` metadata. Schedules a queued sink flush when at least one line was emitted. Does nothing when the job has no log sink.
   * @param {ProducerState} state - The job's producer/log sink state.
   * @param {JobSpec} spec - The job specification supplying kind and label metadata.
   * @param {string} jobId - The job id included in metadata.
   * @param {JobChannel} channel - The output channel of `text`.
   * @param {string} text - The newly appended output text chunk.
   * @returns {void}
   */
  private emitLogLines(
    state: ProducerState,
    spec: JobSpec,
    jobId: string,
    channel: JobChannel,
    text: string
  ): void {
    const sink = state.logSink;
    if (!sink) return;
    const combined = (state.logBuffers.get(channel) ?? "") + text;
    const lines = combined.split("\n");
    const remainder = lines.pop() ?? "";
    state.logBuffers.set(channel, remainder);
    const meta = {
      channel,
      jobId,
      kind: spec.kind,
      label: spec.label,
    };
    let emitted = false;
    for (const rawLine of lines) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.length) continue;
      this.emitLogLine(sink, channel, line, meta);
      emitted = true;
    }
    if (emitted) this.scheduleSinkFlush(state);
  }

  /**
   * @description Flushes partial line buffers as final lines at job settlement.
   * @summary For every channel with a non-empty remainder, strips a trailing `\r`, emits the remainder as a complete line when non-empty, clears the buffers, and reports whether any line was emitted.
   * @param {ProducerState} state - The job's producer/log sink state.
   * @param {JobSpec} spec - The job specification supplying metadata.
   * @param {string} jobId - The job id included in metadata.
   * @returns {boolean} `true` when at least one buffered line was emitted.
   */
  private flushLogBuffers(
    state: ProducerState,
    spec: JobSpec,
    jobId: string
  ): boolean {
    const sink = state.logSink;
    if (!sink) return false;
    let emitted = false;
    for (const [channel, remainder] of state.logBuffers.entries()) {
      if (!remainder.length) continue;
      const line = remainder.endsWith("\r")
        ? remainder.slice(0, -1)
        : remainder;
      if (line.length) {
        this.emitLogLine(sink, channel, line, {
          channel,
          jobId,
          kind: spec.kind,
          label: spec.label,
        });
        emitted = true;
      }
    }
    state.logBuffers.clear();
    return emitted;
  }

  /**
   * @description Schedules one coalesced sink flush after lines are emitted.
   * @summary No-ops when the sink has no `flush` or a flush is already scheduled; otherwise sets the scheduled flag and queues a microtask that clears the flag and queues the sink flush.
   * @param {ProducerState} state - The job's producer/log sink state.
   * @returns {void}
   */
  private scheduleSinkFlush(state: ProducerState): void {
    const sink = state.logSink;
    if (!sink?.flush || state.logFlushScheduled) return;
    state.logFlushScheduled = true;
    queueMicrotask(() => {
      state.logFlushScheduled = false;
      this.queueSinkFlush(state);
    });
  }

  /**
   * @description Queues a sink `flush` call behind earlier flushes and swallows its failure.
   * @summary Chains `sink.flush.call(sink)` onto the job's `logFlushQueue` so flushes stay ordered; rejected flushes resolve the chain without throwing so job handling is not broken by a sink flush failure.
   * @param {ProducerState} state - The job's producer/log sink state.
   * @returns {Promise<void>} A promise resolving when the queued flush chain completes.
   */
  private queueSinkFlush(state: ProducerState): Promise<void> {
    const sink = state.logSink;
    if (!sink?.flush) return state.logFlushQueue;
    const flush = sink.flush;
    state.logFlushQueue = state.logFlushQueue
      .then(() => Promise.resolve(flush.call(sink)))
      .then(
        () => undefined,
        () => undefined
      );
    return state.logFlushQueue;
  }

  /**
   * @description Finalizes task log output before a job settles.
   * @summary When the job has a log sink, flushes any partial per-channel line buffers and returns the queued sink flush promise so settlement awaits it; without a sink resolves immediately.
   * @param {TrackedJob} job - The job being settled.
   * @returns {Promise<void>} A promise resolving after buffered lines and sink flush complete.
   */
  private finalizeTaskLogs(job: TrackedJob): Promise<void> {
    const spec = job.spec;
    if (!job.state.logSink) return Promise.resolve();
    this.flushLogBuffers(job.state, spec, job.id);
    return this.queueSinkFlush(job.state);
  }

  /**
   * @description Appends output text to the ring, mirrors lines to the log sink and emits an output event.
   * @summary Ignores terminal jobs, appends to the ring respecting `retainBytes`, forwards ingressed text to {@link JobRegistry.emitLogLines} for the selected channel (`options.channel ?? "log"`), and emits an `output` event with the chunk when a job is tracked. The ring and event path is unchanged when no log sink exists.
   * @param {ProducerState} state - The job's producer/log sink state.
   * @param {OutputRing} ring - The job's retained output ring.
   * @param {string} text - The output text to append.
   * @param {JobAppendOptions} [options] - Optional channel and gap metadata.
   * @param {JobSpec} spec - The job specification supplying log metadata.
   * @param {string} jobId - The job id.
   * @returns {void}
   */
  private appendRing(
    state: ProducerState,
    ring: OutputRing,
    text: string,
    options: JobAppendOptions | undefined,
    spec: JobSpec,
    jobId: string
  ): void {
    const job = state.job;
    if (job !== undefined && isTerminal(job.status)) return;
    const at = ring.total;
    if (!ring.append(text, options, this.retainBytes)) return;
    this.emitLogLines(
      state,
      spec,
      jobId,
      options?.channel ?? "log",
      text
    );
    if (job !== undefined) {
      const chunk: JobEventChunk = { at, text };
      if (options?.channel !== undefined) chunk.channel = options.channel;
      this.emitOutput(job, chunk);
    }
  }

  /**
   * @description Records the latest progress line and emits a progress event for the job.
   * @summary Ignores terminal jobs, updates the job's progress text and emits a `progress` event when the job is tracked.
   * @param {ProducerState} state - The job's producer state.
   * @param {string} line - The latest progress line.
   * @returns {void}
   */
  private updateProgress(state: ProducerState, line: string): void {
    const job = state.job;
    if (job !== undefined && isTerminal(job.status)) return;
    state.progress = line;
    if (job !== undefined) {
      this.emit({ type: "progress", job: this.view(job) }, job.owner);
    }
  }

  /**
   * @description Settles a job once, awaiting task log finalization before publishing the terminal state.
   * @summary Guards against re-entrant or repeated settlement (`isTerminal` or `settling`). First awaits {@link JobRegistry.finalizeTaskLogs} so buffered sink lines and queued flushes complete before the job is marked terminal; if the job became terminal meanwhile it stops. Then records the outcome (merging any kill reason into detail), clears progress, stores exit code/result/timestamps, trims retained output, wakes waiters, marks the settled promise and emits `settled` (with `awaited` reflecting whether waiters were present) and a final `output` event.
   * @param {TrackedJob} job - The job to settle.
   * @param {JobOutcome} outcome - The producer-reported outcome.
   * @param {JobSettleCause} cause - What triggered settlement (`producer`, `kill` or `teardown`).
   * @param {boolean} producerReported - Whether the outcome was reported by the producer (retained for metadata/audit).
   * @returns {Promise<void>} Resolves after settlement events are emitted.
   */
  private async settle(
    job: TrackedJob,
    outcome: JobOutcome,
    cause: JobSettleCause,
    producerReported: boolean
  ): Promise<void> {
    if (isTerminal(job.status) || job.settling) return;
    job.settling = true;
    await this.finalizeTaskLogs(job);
    if (isTerminal(job.status)) return;
    job.status = outcome.status;
    if (outcome.status === "killed" && job.killReason !== undefined) {
      job.detail =
        outcome.detail !== undefined
          ? `${outcome.detail}; ${job.killReason}`
          : job.killReason;
    } else if (outcome.detail !== undefined) {
      job.detail = outcome.detail;
    }
    job.state.progress = undefined;
    job.exitCode = outcome.exitCode;
    job.result = outcome.result;
    job.finishedAt = Date.now();
    job.ring.trim(
      Math.max(this.settledRetainBytes, job.ring.total - job.modelCursor)
    );
    const waitResolvers = [...job.waitResolvers];
    job.waitResolvers.clear();
    for (const resolveWait of waitResolvers) resolveWait();
    job.markSettled();
    void producerReported;
    this.emit(
      {
        type: "settled",
        job: this.view(job),
        cause,
        awaited: waitResolvers.length > 0,
      },
      job.owner
    );
    this.emitOutput(job);
  }

  private drop(jobs: readonly TrackedJob[]): void {
    for (const job of jobs) {
      if (!this.store.has(job.id)) continue;
      this.store.delete(job.id);
      this.emit({ type: "removed", job: this.view(job) }, job.owner);
    }
  }
}
