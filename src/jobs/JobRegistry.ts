import { randomUUID } from "node:crypto";
import { JobEventHub } from "./events";
import { JobError } from "./errors";
import { OutputRing } from "./ring";
import type {
  JobAppendOptions,
  JobChannel,
  JobEvent,
  JobEvents,
  JobHandle,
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
}

interface TrackedJob {
  id: string;
  kind: string;
  label: string;
  owner: string | undefined;
  outputLimitBytes: number | undefined;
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

export class JobRegistry {
  readonly events: JobEvents;

  private readonly maxConcurrentJobsPerOwner: number;
  private readonly retainBytes: number;
  private readonly settledRetainBytes: number;
  private readonly store = new Map<string, TrackedJob>();
  private readonly hub: JobEventHub;
  private disposed = false;

  constructor(options: JobRegistryOptions = {}) {
    this.maxConcurrentJobsPerOwner =
      options.maxConcurrentJobsPerOwner ?? DEFAULT_MAX_JOBS_PER_OWNER;
    this.retainBytes = options.retainBytes ?? DEFAULT_RETAIN_BYTES;
    this.settledRetainBytes =
      options.settledRetainBytes ?? DEFAULT_SETTLED_RETAIN_BYTES;
    this.hub = new JobEventHub();
    this.events = {
      subscribe: (filter, listener) => this.hub.subscribe(filter, listener),
    };
  }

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
    const state: ProducerState = { progress: undefined, job: undefined };
    const handle: JobHandle = {
      id,
      append: (text, options) => this.appendRing(state, ring, text, options),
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
      this.settle(
        job,
        outcome,
        job.settleCause ?? "producer",
        producerReported
      );
    });

    return this.view(job);
  }

  start(spec: JobSpec): JobView {
    return this.create(spec);
  }

  list(caller?: string): JobView[] {
    return [...this.store.values()]
      .filter((job) => job.owner === undefined || job.owner === caller)
      .map((job) => this.view(job));
  }

  get(id: string, caller?: string): JobView {
    return this.view(this.expect(id, caller));
  }

  output(id: string, caller?: string): JobRead {
    return this.readJob(this.expect(id, caller));
  }

  read(id: string, caller?: string): JobRead {
    return this.output(id, caller);
  }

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
        this.settle(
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

  private appendRing(
    state: ProducerState,
    ring: OutputRing,
    text: string,
    options?: JobAppendOptions
  ): void {
    const job = state.job;
    if (job !== undefined && isTerminal(job.status)) return;
    const at = ring.total;
    if (!ring.append(text, options, this.retainBytes)) return;
    if (job !== undefined) {
      const chunk: JobEventChunk = { at, text };
      if (options?.channel !== undefined) chunk.channel = options.channel;
      this.emitOutput(job, chunk);
    }
  }

  private updateProgress(state: ProducerState, line: string): void {
    const job = state.job;
    if (job !== undefined && isTerminal(job.status)) return;
    state.progress = line;
    if (job !== undefined) {
      this.emit({ type: "progress", job: this.view(job) }, job.owner);
    }
  }

  private settle(
    job: TrackedJob,
    outcome: JobOutcome,
    cause: JobSettleCause,
    producerReported: boolean
  ): void {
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
