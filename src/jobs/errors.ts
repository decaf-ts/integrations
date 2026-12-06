import { InternalError } from "@decaf-ts/db-decorators";

export const JOB_ERROR_CODES = [
  "JOB_NOT_FOUND",
  "JOB_FOREIGN_OWNER",
  "JOB_LIMIT_REACHED",
  "JOB_INVALID",
  "JOB_STILL_RUNNING",
] as const;

export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

const STATUS_BY_CODE: Record<JobErrorCode, number> = {
  JOB_NOT_FOUND: 404,
  JOB_FOREIGN_OWNER: 403,
  JOB_LIMIT_REACHED: 429,
  JOB_INVALID: 400,
  JOB_STILL_RUNNING: 409,
};

export class JobError extends InternalError {
  readonly jobCode: JobErrorCode;

  constructor(message: string, jobCode: JobErrorCode, cause?: unknown) {
    super(message, "JobError", STATUS_BY_CODE[jobCode]);
    this.name = "JobError";
    this.jobCode = jobCode;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}
