export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ConfinedSandboxMode = Exclude<SandboxMode, "danger-full-access">;

export const SANDBOX_MODES: readonly SandboxMode[] = [
  "read-only",
  "workspace-write",
  "danger-full-access",
];

export const CONFINED_SANDBOX_MODES: readonly ConfinedSandboxMode[] = [
  "read-only",
  "workspace-write",
];

export function isSandboxMode(value: unknown): value is SandboxMode {
  return (
    typeof value === "string" &&
    (SANDBOX_MODES as readonly string[]).includes(value)
  );
}

export function isConfinedSandboxMode(
  value: unknown
): value is ConfinedSandboxMode {
  return (
    typeof value === "string" &&
    (CONFINED_SANDBOX_MODES as readonly string[]).includes(value)
  );
}

export interface SandboxExecutionPolicy {
  mode: SandboxMode;
  workspaceRoot: string;
  additionalWritableRoots?: readonly string[];
  sessionId?: string;
}

export interface SandboxPolicy extends SandboxExecutionPolicy {
  mode: ConfinedSandboxMode;
}

export type SandboxEnforcement = "full" | "partial";

export interface RunnerFailureRule {
  allowedExitCodes?: readonly number[];
  fatalSignatures: readonly string[];
  informationalLines?: readonly string[];
}

export interface ConfinedArgv {
  argv: string[];
  enforcement: SandboxEnforcement;
  denialSignatures: readonly string[];
  runnerFailureRules: readonly RunnerFailureRule[];
}

export type SandboxRunner =
  | "bwrap"
  | "landlock"
  | "seatbelt"
  | "windows-acl";

export type SandboxPlatform = NodeJS.Platform | string;

export interface SandboxProbe {
  (): boolean;
}

export interface LandlockProbe {
  (launcher: string): SandboxEnforcement | "unusable";
}

export interface SelectedSandboxRunner {
  runner: SandboxRunner;
  enforcement: SandboxEnforcement;
}

export interface LocalSandboxConfig {
  runnerCommand?: readonly string[];
  runnerFailureSignatures?: readonly string[];
  probeTimeoutMs?: number;
  landlockLauncher?: string;
  seatbeltExec?: string;
  windowsAclRunnerArgs?: readonly string[];
  platform?: SandboxPlatform;
  additionalWritableRoots?: readonly string[];
}

export interface SandboxInternals {
  platform?: SandboxPlatform;
  chain?: readonly SandboxRunner[];
  probeBwrap?: SandboxProbe;
  probeLandlock?: LandlockProbe;
  probeSeatbelt?: SandboxProbe;
  probeWindowsAcl?: SandboxProbe;
  landlockLauncher?: string;
  seatbeltExec?: string;
  windowsAclRunnerArgs?: readonly string[];
  windowsAclRunnerEntry?: string;
  rmTempDir?: (path: string) => void;
}

export interface SandboxRunnerFailure {
  detail: string;
}
