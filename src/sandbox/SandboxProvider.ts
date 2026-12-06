import { classifyRunnerFailure } from "./diagnostics";
import type {
  ConfinedArgv,
  SandboxExecutionPolicy,
  SandboxRunnerFailure,
} from "./types";

export abstract class SandboxProvider {
  abstract confine(
    argv: readonly string[],
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal
  ): Promise<ConfinedArgv>;

  classifyFailure(
    exitCode: number | null,
    stderr: string,
    wrap: ConfinedArgv
  ): SandboxRunnerFailure | undefined {
    return classifyRunnerFailure(exitCode, stderr, wrap.runnerFailureRules);
  }
}

export default SandboxProvider;
