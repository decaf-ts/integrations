import type { BoundedOutputBuffer } from "./output";

export type ProcessOwnerId = string;

export interface ProcessSpawnSpec {
  argv: readonly string[];
  owner?: ProcessOwnerId;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stdin?: string | "ignore";
}

export interface ProcessOutputSnapshot {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  stdoutRetainedBytes: number;
  stderrRetainedBytes: number;
}

export interface ProcessResult extends ProcessOutputSnapshot {
  id: string;
  owner: ProcessOwnerId;
  pid: number | undefined;
  argv: readonly string[];
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
}

export interface ProcessInfo {
  id: string;
  owner: ProcessOwnerId;
  pid: number | undefined;
  argv: readonly string[];
  cwd: string;
  running: boolean;
  startedAt: number;
  elapsedMs: number;
}

export interface ManagedProcessHandle {
  readonly id: string;
  readonly owner: ProcessOwnerId;
  readonly pid: number | undefined;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly stdout: BoundedOutputBuffer;
  readonly stderr: BoundedOutputBuffer;
  readonly done: Promise<ProcessResult>;
  readonly running: boolean;
  terminate(signal?: NodeJS.Signals): void;
  snapshot(): ProcessInfo;
  output(): ProcessOutputSnapshot;
}
