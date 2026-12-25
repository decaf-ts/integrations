import type { Logger } from "@decaf-ts/logging";

export type JobId = string;

export type JobStatus =
  | "running"
  | "stopping"
  | "completed"
  | "killed"
  | "failed";

export type JobChannel = "stdout" | "stderr" | "log";

export type JobSettleCause = "producer" | "kill" | "teardown";

export interface JobAppendOptions {
  channel?: JobChannel;
  gapBefore?: true;
}

export interface JobChunk {
  at: number;
  text: string;
  channel?: JobChannel;
  gapBefore?: true;
}

export interface JobOutcome {
  status: "completed" | "killed" | "failed";
  detail?: string;
  exitCode?: number;
  result?: string;
}

export interface JobHandle {
  readonly id: JobId;
  append(text: string, options?: JobAppendOptions): void;
  updateProgress(line: string): void;
}

export interface JobHooks {
  cancel(reason?: string): void;
  done: Promise<JobOutcome>;
}

/**
 * @description Sink that mirrors background-job output lines into a decaf logger.
 * @summary Supplies the {@link Logger} used to emit each complete output line (stdout and other channels as `info`, stderr as `error`) plus an optional `flush` callback. The registry lines-buffers each channel, emits only complete lines, and awaits `flush` before settling the job so buffered task logs can be persisted.
 * @interface JobLogSink
 * @property {Logger} logger - The logger that receives each complete output line with `{ channel, jobId, kind, label }` metadata.
 * @property {function(): Promise<void> | void} [flush] - Optional callback that flushes the logger's buffered entries; awaited by the registry before settlement.
 * @memberOf module:integrations
 */
export interface JobLogSink {
  logger: Logger;
  flush?: () => Promise<void> | void;
}

/**
 * @description Specification describing how a background job is labelled and started.
 * @summary Provides the registry-facing metadata plus the `run` hook that starts the job and returns its cancel/done controls. An optional per-job `logSink` lets a job mirror its output lines into a specific logger, overriding registry-level options and ambient task logging.
 * @interface JobSpec
 * @property {string} kind - Non-empty job kind used as an id prefix and log metadata.
 * @property {string} label - Non-empty human-readable job label.
 * @property {string} [owner] - Optional owner responsible for the job; used for access checks and concurrency limits.
 * @property {number} [outputLimitBytes] - Optional positive output retention limit in bytes.
 * @property {JobLogSink} [logSink] - Optional per-job log sink; takes precedence over `JobRegistryOptions.logSink` and the ambient task log context.
 * @property {function(JobHandle): JobHooks} run - Starts the job with a handle for appending output and progress, returning its cancel and done controls.
 * @memberOf module:integrations
 */
export interface JobSpec {
  kind: string;
  label: string;
  owner?: string;
  outputLimitBytes?: number;
  logSink?: JobLogSink;
  run(job: JobHandle): JobHooks;
}

export interface JobOutputCoordinates {
  total: number;
  earliest: number;
}

export interface JobView {
  id: JobId;
  kind: string;
  label: string;
  owner?: string;
  outputLimitBytes?: number;
  status: JobStatus;
  progress?: string;
  detail?: string;
  exitCode?: number;
  startedAt: number;
  finishedAt?: number;
  output: JobOutputCoordinates;
}

export interface JobRead {
  chunks: JobChunk[];
  lossy: boolean;
  result?: string;
  job: JobView;
}

export interface JobOutputRead {
  chunks: JobChunk[];
  next: number;
  lossy: boolean;
}

export type JobEvent =
  | {
      readonly type: "registered" | "progress" | "stopping" | "removed";
      readonly job: JobView;
    }
  | {
      readonly type: "settled";
      readonly job: JobView;
      readonly cause: JobSettleCause;
      readonly awaited: boolean;
    }
  | {
      readonly type: "output";
      readonly id: JobId;
      readonly owner?: string;
      readonly total: number;
      readonly chunk?: JobChunk;
    };

export type JobEventFilter =
  | { readonly owner: string }
  | { readonly owners: "all" };

export type JobEventListener = (event: JobEvent) => void;

export interface JobEvents {
  subscribe(filter: JobEventFilter, listener: JobEventListener): () => void;
}

/**
 * @description Configuration options for constructing a {@link JobRegistry}.
 * @summary Controls per-owner concurrency, output retention and the default task log sink. When `logSink` is a function it is resolved per job after an explicit `spec.logSink`; when both are absent the registry falls back to the ambient task log context.
 * @interface JobRegistryOptions
 * @property {number} [maxConcurrentJobsPerOwner] - Maximum concurrently running/stopping jobs per owner; defaults to the registry default.
 * @property {number} [retainBytes] - Output ring retention cap in bytes for running jobs.
 * @property {number} [settledRetainBytes] - Retained output bytes kept for settled jobs.
 * @property {JobLogSink | function(JobSpec): (JobLogSink | undefined)} [logSink] - Default log sink or per-spec resolver used when a job has no explicit `spec.logSink`; if it yields nothing, the ambient task log context is used.
 * @memberOf module:integrations
 */
export interface JobRegistryOptions {
  maxConcurrentJobsPerOwner?: number;
  retainBytes?: number;
  settledRetainBytes?: number;
  logSink?: JobLogSink | ((spec: JobSpec) => JobLogSink | undefined);
}
