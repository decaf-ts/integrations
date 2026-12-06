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

export interface JobSpec {
  kind: string;
  label: string;
  owner?: string;
  outputLimitBytes?: number;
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

export interface JobRegistryOptions {
  maxConcurrentJobsPerOwner?: number;
  retainBytes?: number;
  settledRetainBytes?: number;
}
