import { InternalError } from "@decaf-ts/db-decorators";
import type { ProcessOutputSnapshot } from "./types";

export interface ProcessFailureDetails {
  processId: string;
  owner: string;
  argv: readonly string[];
  cwd: string;
  timeoutMs?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: ProcessOutputSnapshot;
}

export class ProcessError extends InternalError {
  constructor(msg: string | Error, name = "ProcessError", code = 500) {
    super(msg, name, code);
    this.name = name;
  }
}

export class ProcessValidationError extends ProcessError {
  constructor(msg: string | Error) {
    super(msg, "ProcessValidationError", 400);
  }
}

export class ProcessSpawnError extends ProcessError {
  readonly processId: string;

  constructor(processId: string, msg: string | Error) {
    super(msg, "ProcessSpawnError", 500);
    this.processId = processId;
  }
}

export class ProcessTimeoutError extends ProcessError {
  readonly processId: string;
  readonly owner: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: ProcessOutputSnapshot;

  constructor(details: ProcessFailureDetails & { timeoutMs: number }) {
    super(
      `process ${JSON.stringify(details.argv[0] ?? "")} (${details.processId}) timed out after ${details.timeoutMs}ms`,
      "ProcessTimeoutError",
      504
    );
    this.processId = details.processId;
    this.owner = details.owner;
    this.argv = details.argv;
    this.cwd = details.cwd;
    this.timeoutMs = details.timeoutMs;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.output = details.output;
  }
}

export class ProcessCancelledError extends ProcessError {
  readonly processId: string;
  readonly owner: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: ProcessOutputSnapshot;

  constructor(details: ProcessFailureDetails) {
    super(
      `process ${JSON.stringify(details.argv[0] ?? "")} (${details.processId}) was cancelled`,
      "ProcessCancelledError",
      499
    );
    this.processId = details.processId;
    this.owner = details.owner;
    this.argv = details.argv;
    this.cwd = details.cwd;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.output = details.output;
  }
}
