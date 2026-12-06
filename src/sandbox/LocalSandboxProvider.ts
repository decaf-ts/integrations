import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { SandboxProvider } from "./SandboxProvider";
import {
  SandboxUnavailableError,
  SandboxValidationError,
} from "./errors";
import { canonicalPath } from "./roots";
import {
  bwrapProfileArgs,
  landlockProfileArgs,
  seatbeltProfileArgs,
} from "./profiles";
import type {
  ConfinedArgv,
  ConfinedSandboxMode,
  LocalSandboxConfig,
  RunnerFailureRule,
  SandboxEnforcement,
  SandboxInternals,
  SandboxExecutionPolicy,
  SandboxPolicy,
  SandboxRunner,
  SelectedSandboxRunner,
} from "./types";
import { isConfinedSandboxMode } from "./types";

const PLATFORM_CHAINS: Record<string, readonly SandboxRunner[]> = {
  linux: ["bwrap", "landlock"],
  darwin: ["seatbelt"],
  win32: ["windows-acl"],
};

const STATIC_ENFORCEMENT: Record<SandboxRunner, SandboxEnforcement> = {
  bwrap: "full",
  landlock: "full",
  seatbelt: "full",
  "windows-acl": "partial",
};

const DENIAL_SIGNATURES: Record<SandboxRunner | "runnerCommand", readonly string[]> = {
  bwrap: ["read-only file system"],
  landlock: ["permission denied"],
  seatbelt: ["operation not permitted"],
  "windows-acl": [
    "access is denied",
    "access to the path",
    "permission denied",
    "operation not permitted",
  ],
  runnerCommand: ["read-only file system", "permission denied"],
};

const LANDLOCK_LAUNCHER = "landlock-run";
const LANDLOCK_FAILURE_EXIT = 125;
const WINDOWS_ACL_FAILURE_EXIT = 127;

const RUNNER_FAILURE_RULES: Record<SandboxRunner, readonly RunnerFailureRule[]> = {
  bwrap: [{ fatalSignatures: ["bwrap: "] }],
  landlock: [
    {
      allowedExitCodes: [LANDLOCK_FAILURE_EXIT],
      fatalSignatures: [`${LANDLOCK_LAUNCHER}: `],
      informationalLines: [
        `${LANDLOCK_LAUNCHER}: partial enforcement (older Landlock ABI)`,
      ],
    },
  ],
  seatbelt: [{ fatalSignatures: ["sandbox-exec: "] }],
  "windows-acl": [
    {
      allowedExitCodes: [WINDOWS_ACL_FAILURE_EXIT],
      fatalSignatures: ["windows-acl-run: "],
    },
  ],
};

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new SandboxValidationError(
      `sandbox-local: ${name} must be a positive finite number`
    );
  }
}

function assertArgv(argv: unknown): string[] {
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((item) => typeof item === "string")
  ) {
    throw new SandboxValidationError(
      "sandbox confine requires a non-empty argv array of strings"
    );
  }
  return [...(argv as string[])];
}

function assertMode(mode: unknown): ConfinedSandboxMode {
  if (!isConfinedSandboxMode(mode)) {
    throw new SandboxValidationError(
      `sandbox-local: unsupported confined mode ${JSON.stringify(mode)}`
    );
  }
  return mode;
}

function defaultProbeBwrap(timeoutMs: number): boolean {
  const probe = spawnSync(
    "bwrap",
    [
      ...bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/" }),
      "--",
      "true",
    ],
    { timeout: timeoutMs, stdio: "ignore" }
  );
  return probe.status === 0;
}

function defaultProbeSeatbelt(seatbeltExec: string, timeoutMs: number): boolean {
  const probe = spawnSync(
    seatbeltExec,
    [
      ...seatbeltProfileArgs({ mode: "read-only", workspaceRoot: "/" }),
      "--",
      "true",
    ],
    { timeout: timeoutMs, stdio: "ignore" }
  );
  return probe.status === 0;
}

function defaultProbeLandlock(
  launcher: string,
  timeoutMs: number
): SandboxEnforcement | "unusable" {
  const report = spawnSync(launcher, ["--probe"], {
    timeout: timeoutMs,
    encoding: "utf8",
  });
  if (report.status === 0 && typeof report.stdout === "string") {
    const lowered = report.stdout.toLowerCase();
    if (lowered.includes("partial")) return "partial";
    return "full";
  }
  const probe = spawnSync(
    launcher,
    [
      ...landlockProfileArgs({ mode: "read-only", workspaceRoot: "/" }),
      "--",
      "true",
    ],
    { timeout: timeoutMs, stdio: "ignore" }
  );
  return probe.status === 0 ? "full" : "unusable";
}

function defaultProbeWindowsAcl(
  invocation: readonly string[] | undefined,
  timeoutMs: number
): boolean {
  if (invocation === undefined || invocation.length === 0) return false;
  const program = invocation[0];
  if (program === undefined) return false;
  const probe = spawnSync(
    program,
    [
      ...invocation.slice(1),
      "--workspace",
      tmpdir(),
      "--temp",
      tmpdir(),
      "--mode",
      "read-only",
      "--",
      "cmd",
      "/c",
      "exit",
      "0",
    ],
    { timeout: timeoutMs, stdio: "ignore" }
  );
  return probe.status === 0;
}

export class LocalSandboxProvider extends SandboxProvider {
  internals: SandboxInternals = {};

  private readonly runnerCommand: string[] | undefined;
  private readonly configuredRunnerFailureSignatures: string[];
  private readonly probeTimeoutMs: number;
  private readonly landlockLauncherConfig: string | undefined;
  private readonly seatbeltExecConfig: string | undefined;
  private readonly windowsAclRunnerArgsConfig: string[] | undefined;
  private selectedRunner: SelectedSandboxRunner | "unavailable" | undefined;

  constructor(config: LocalSandboxConfig = {}) {
    super();
    const runner = [...(config.runnerCommand ?? [])];
    const signatures = [...(config.runnerFailureSignatures ?? [])];
    if (runner.length === 0 && signatures.length > 0) {
      throw new SandboxValidationError(
        "sandbox-local: runnerFailureSignatures requires runnerCommand"
      );
    }
    if (runner.length > 0 && signatures.length === 0) {
      throw new SandboxValidationError(
        "sandbox-local: runnerCommand requires at least one runnerFailureSignatures entry"
      );
    }
    if (
      signatures.some(
        (signature) => signature.trim().length === 0 || /[\r\n]/u.test(signature)
      )
    ) {
      throw new SandboxValidationError(
        "sandbox-local: runnerFailureSignatures entries must be non-empty single-line strings"
      );
    }
    this.runnerCommand = runner.length > 0 ? runner : undefined;
    this.configuredRunnerFailureSignatures = signatures;
    this.probeTimeoutMs = config.probeTimeoutMs ?? 5_000;
    assertPositiveFinite("probeTimeoutMs", this.probeTimeoutMs);
    this.landlockLauncherConfig = config.landlockLauncher;
    this.seatbeltExecConfig = config.seatbeltExec;
    this.windowsAclRunnerArgsConfig = config.windowsAclRunnerArgs
      ? [...config.windowsAclRunnerArgs]
      : undefined;
  }

  async confine(
    argv: readonly string[],
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal
  ): Promise<ConfinedArgv> {
    signal?.throwIfAborted();
    const resolvedArgv = assertArgv(argv);
    if (!policy || typeof policy !== "object") {
      throw new SandboxValidationError(
        "sandbox confine requires a resolved policy object"
      );
    }
    if (policy.mode === "danger-full-access") {
      return {
        argv: resolvedArgv,
        enforcement: "full",
        denialSignatures: [],
        runnerFailureRules: [],
      };
    }
    const mode = assertMode(policy.mode);
    if (typeof policy.workspaceRoot !== "string" || policy.workspaceRoot.length === 0) {
      throw new SandboxValidationError(
        "sandbox confine requires a non-empty policy workspace root"
      );
    }
    const normalized: SandboxPolicy = {
      ...policy,
      mode,
      workspaceRoot: canonicalPath(policy.workspaceRoot),
    };
    if (this.runnerCommand !== undefined) {
      return {
        argv: [
          ...this.runnerCommand,
          ...bwrapProfileArgs(normalized),
          "--",
          ...resolvedArgv,
        ],
        enforcement: "full",
        denialSignatures: DENIAL_SIGNATURES.runnerCommand,
        runnerFailureRules: [
          { fatalSignatures: this.configuredRunnerFailureSignatures },
        ],
      };
    }
    const selected = this.selectRunner(mode);
    const runnerArgv = this.runnerArgv(selected.runner, normalized);
    return {
      argv: [...runnerArgv, "--", ...resolvedArgv],
      enforcement: selected.enforcement,
      denialSignatures: DENIAL_SIGNATURES[selected.runner],
      runnerFailureRules: RUNNER_FAILURE_RULES[selected.runner],
    };
  }

  private runnerArgv(runner: SandboxRunner, policy: SandboxPolicy): string[] {
    switch (runner) {
      case "bwrap":
        return ["bwrap", ...bwrapProfileArgs(policy)];
      case "landlock":
        return [this.landlockLauncher(), ...landlockProfileArgs(policy)];
      case "seatbelt":
        return [this.seatbeltExec(), ...seatbeltProfileArgs(policy)];
      case "windows-acl": {
        const invocation = this.windowsAclRunnerInvocation();
        if (invocation === undefined) {
          throw new SandboxUnavailableError(
            policy.mode,
            "no windows-acl restricted-token runner is configured"
          );
        }
        return [
          ...invocation,
          "--workspace",
          policy.workspaceRoot,
          "--temp",
          tmpdir(),
          "--mode",
          policy.mode,
        ];
      }
      default:
        return assertNeverRunner(runner);
    }
  }

  private selectRunner(mode: ConfinedSandboxMode): SelectedSandboxRunner {
    this.selectedRunner ??= this.chainVerdict();
    if (this.selectedRunner === "unavailable") {
      throw new SandboxUnavailableError(mode);
    }
    return this.selectedRunner;
  }

  private chainVerdict(): SelectedSandboxRunner | "unavailable" {
    const chain =
      this.internals.chain ??
      PLATFORM_CHAINS[
        this.internals.platform ?? process.platform
      ] ??
      [];
    const [first, ...rest] = chain;
    if (first === undefined) return "unavailable";
    if (rest.length === 0) {
      return { runner: first, enforcement: STATIC_ENFORCEMENT[first] };
    }
    for (const runner of chain) {
      if (runner === "windows-acl" && this.windowsAclRunnerInvocation() === undefined) {
        continue;
      }
      const enforcement = this.probeRunner(runner);
      if (enforcement !== "unusable") {
        return { runner, enforcement };
      }
    }
    return "unavailable";
  }

  private probeRunner(runner: SandboxRunner): SandboxEnforcement | "unusable" {
    switch (runner) {
      case "bwrap": {
        const probe =
          this.internals.probeBwrap ??
          (() => defaultProbeBwrap(this.probeTimeoutMs));
        return probe() ? "full" : "unusable";
      }
      case "landlock": {
        const probe =
          this.internals.probeLandlock ??
          ((launcher: string) =>
            defaultProbeLandlock(launcher, this.probeTimeoutMs));
        return probe(this.landlockLauncher());
      }
      case "seatbelt": {
        const probe =
          this.internals.probeSeatbelt ??
          ((exec: string) => defaultProbeSeatbelt(exec, this.probeTimeoutMs));
        return probe(this.seatbeltExec()) ? "full" : "unusable";
      }
      case "windows-acl": {
        const probe =
          this.internals.probeWindowsAcl ??
          (() =>
            defaultProbeWindowsAcl(
              this.windowsAclRunnerInvocation(),
              this.probeTimeoutMs
            ));
        return probe() ? "partial" : "unusable";
      }
      default:
        return assertNeverRunner(runner);
    }
  }

  private landlockLauncher(): string {
    return (
      this.internals.landlockLauncher ??
      this.landlockLauncherConfig ??
      LANDLOCK_LAUNCHER
    );
  }

  private seatbeltExec(): string {
    return this.internals.seatbeltExec ?? this.seatbeltExecConfig ?? "sandbox-exec";
  }

  private windowsAclRunnerInvocation(): string[] | undefined {
    const args =
      this.internals.windowsAclRunnerArgs ?? this.windowsAclRunnerArgsConfig;
    return args === undefined || args.length === 0 ? undefined : [...args];
  }

  dispose(): void {
    this.selectedRunner = undefined;
  }
}

function assertNeverRunner(runner: never): never {
  throw new SandboxValidationError(
    `sandbox-local: unsupported runner ${String(runner)}`
  );
}
