import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { JobError } from "./errors";
import type { JobHooks, JobOutcome, JobSpec } from "./types";

export interface CommandJobInput {
  argv: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  owner?: string;
  label?: string;
  kind?: string;
  graceMs?: number;
}

const DEFAULT_GRACE_MS = 250;

function assertArgv(argv: unknown): string[] {
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((item) => typeof item === "string")
  ) {
    throw new JobError(
      "job argv must be a non-empty array of strings",
      "JOB_INVALID"
    );
  }
  const [program] = argv as string[];
  if (!program || program.trim().length === 0) {
    throw new JobError("job argv[0] must be a program name", "JOB_INVALID");
  }
  return [...(argv as string[])];
}

function terminateGroup(
  child: ChildProcess | undefined,
  signal: NodeJS.Signals
): void {
  const pid = child?.pid;
  if (pid === undefined || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child?.kill(signal);
    } catch {
      // The group is already gone; termination stays idempotent.
    }
  }
}

export function createCommandSpec(input: CommandJobInput): JobSpec {
  const argv = assertArgv(input.argv);
  const cwd = resolve(input.cwd ?? process.cwd());
  const label =
    typeof input.label === "string" && input.label.trim().length > 0
      ? input.label
      : argv.join(" ");
  const kind =
    typeof input.kind === "string" && input.kind.trim().length > 0
      ? input.kind
      : "bash";
  const graceMs =
    Number.isInteger(input.graceMs) && (input.graceMs as number) > 0
      ? (input.graceMs as number)
      : DEFAULT_GRACE_MS;

  return {
    kind,
    label,
    owner: input.owner,
    run(job): JobHooks {
      const [program, ...args] = argv;
      let child: ChildProcess | undefined;
      let settled = false;
      let cancelRequested = false;
      let cancelReason: string | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      let resolveDone!: (outcome: JobOutcome) => void;
      const done = new Promise<JobOutcome>((resolvePromise) => {
        resolveDone = resolvePromise;
      });

      const settle = (outcome: JobOutcome): void => {
        if (settled) return;
        settled = true;
        if (escalation !== undefined) {
          clearTimeout(escalation);
          escalation = undefined;
        }
        resolveDone(outcome);
      };

      try {
        child = spawn(program, args, {
          cwd,
          env: input.env ? { ...process.env, ...input.env } : process.env,
          shell: false,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: unknown) {
        settle({ status: "failed", detail: String(error) });
        return {
          cancel: () => undefined,
          done,
        };
      }

      child.stdout?.on("data", (chunk: Buffer | string) => {
        job.append(chunk.toString(), { channel: "stdout" });
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        job.append(chunk.toString(), { channel: "stderr" });
      });
      child.once("error", (error: Error) => {
        settle({ status: "failed", detail: String(error) });
      });
      child.once("close", (code, signal) => {
        if (settled) return;
        if (cancelRequested) {
          settle({
            status: "killed",
            exitCode: code === null ? undefined : code,
            detail: cancelReason ?? `signal: ${signal ?? "none"}`,
          });
          return;
        }
        settle({
          status: code === 0 ? "completed" : "failed",
          exitCode: code === null ? undefined : code,
          detail: `exit code: ${code === null ? "none" : code}`,
        });
      });

      return {
        cancel(reason?: string): void {
          if (settled || cancelRequested) return;
          cancelRequested = true;
          cancelReason = reason;
          terminateGroup(child, "SIGTERM");
          escalation = setTimeout(() => {
            if (settled) return;
            terminateGroup(child, "SIGKILL");
          }, graceMs);
          escalation.unref?.();
        },
        done,
      };
    },
  };
}
