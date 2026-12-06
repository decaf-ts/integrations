import type { JobOutcome, JobSpec } from "../../../src/jobs";

/** Resolves after a real timer delay. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProducerOptions {
  kind?: string;
  label?: string;
  owner?: string;
  chunks?: string[];
  result?: string;
  status?: "completed" | "failed";
  detail?: string;
}

/**
 * A deterministic in-process producer: it appends the supplied chunks and then
 * settles with a single outcome. Used to exercise the registry without relying
 * on a subprocess.
 */
export function producerSpec(options: ProducerOptions = {}): JobSpec {
  const {
    kind = "test",
    label = "producer",
    owner,
    chunks = ["first\n", "second\n"],
    result,
    status = "completed",
    detail,
  } = options;
  const outcome: JobOutcome = { status };
  if (result !== undefined) outcome.result = result;
  if (detail !== undefined) outcome.detail = detail;
  return {
    kind,
    label,
    owner,
    run(job) {
      for (const chunk of chunks) job.append(chunk, { channel: "stdout" });
      return {
        cancel() {
          // This producer already queued its work and settles on its own.
        },
        done: Promise.resolve(outcome),
      };
    },
  };
}

export interface LiveJob {
  spec: JobSpec;
  cancelReasons: string[];
}

/**
 * A producer that stays running until `cancel(...)` is called, at which point
 * it settles `killed` and records the cancellation reason.
 */
export function liveSpec(options: ProducerOptions = {}): LiveJob {
  const cancelReasons: string[] = [];
  const { kind = "test", label = "live", owner, chunks = ["working\n"] } =
    options;
  const spec: JobSpec = {
    kind,
    label,
    owner,
    run(job) {
      for (const chunk of chunks) job.append(chunk, { channel: "stdout" });
      let resolveDone!: (outcome: JobOutcome) => void;
      const done = new Promise<JobOutcome>((resolve) => {
        resolveDone = resolve;
      });
      return {
        cancel(reason?: string) {
          cancelReasons.push(reason ?? "");
          resolveDone(
            reason !== undefined
              ? { status: "killed", detail: reason }
              : { status: "killed" }
          );
        },
        done,
      };
    },
  };
  return { spec, cancelReasons };
}
