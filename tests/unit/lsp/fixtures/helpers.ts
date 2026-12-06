import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LspServerConfig } from "../../../../src/lsp";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the real stdio LSP fixture script. */
export const LSP_FIXTURE = join(HERE, "lsp-server.cjs");

export interface TempWorkspace {
  /** Base temp dir; marker files live here, outside the workspace. */
  readonly base: string;
  /** Workspace root handed to the provider (canonicalized by it). */
  readonly workspaceRoot: string;
  /** Canonical workspace path after `realpath`. */
  readonly canonicalRoot: string;
  /** Canonical `subject.ts` path. */
  readonly subjectFile: string;
  readonly pidFile: string;
  readonly exitFile: string;
  readonly referencesFile: string;
  dispose(): Promise<void>;
}

/** Create an isolated workspace containing `subject.ts` plus teardown markers. */
export async function createWorkspace(): Promise<TempWorkspace> {
  const base = await mkdtemp(join(tmpdir(), "integrations-lsp-"));
  const workspaceRoot = join(base, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const subjectFile = join(workspaceRoot, "subject.ts");
  await writeFile(
    subjectFile,
    "export const subject = 42;\nexport function use() {\n  return subject;\n}\n",
    "utf8"
  );
  const canonicalRoot = await realpath(workspaceRoot);
  return {
    base,
    workspaceRoot,
    canonicalRoot,
    subjectFile: join(canonicalRoot, "subject.ts"),
    pidFile: join(base, "fixture.pid"),
    exitFile: join(base, "fixture.exit"),
    referencesFile: join(base, "fixture.references.log"),
    dispose: () => rm(base, { recursive: true, force: true }),
  };
}

export interface FixtureOverrides {
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killGraceMs?: number;
}

/** Build a stdio config for the fixture with short, explicit budgets. */
export function fixtureConfig(
  workspace: TempWorkspace,
  overrides: FixtureOverrides = {}
): LspServerConfig {
  return {
    transport: "stdio",
    serverName: "fixture",
    command: process.execPath,
    args: [LSP_FIXTURE],
    extensionToLanguage: { ".ts": "typescript" },
    requestTimeoutMs: overrides.requestTimeoutMs ?? 5_000,
    startupTimeoutMs: overrides.startupTimeoutMs ?? 5_000,
    shutdownTimeoutMs: overrides.shutdownTimeoutMs ?? 2_000,
    killGraceMs: overrides.killGraceMs ?? 500,
    env: {
      LSP_FIXTURE_PID_FILE: workspace.pidFile,
      LSP_FIXTURE_EXIT_FILE: workspace.exitFile,
      LSP_FIXTURE_REFERENCES_FILE: workspace.referencesFile,
      ...(overrides.env ?? {}),
    },
  };
}

/** Parse the raw params recorded by the fixture for every references request. */
export async function readReferenceRequests(
  workspace: TempWorkspace
): Promise<Array<Record<string, any>>> {
  const raw = await readFile(workspace.referencesFile, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

/** True while the process is still alive (EPERM means alive but not ours). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Poll until the pid is gone, bounded by `timeoutMs`. */
export async function waitForDeath(
  pid: number,
  timeoutMs = 5_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolveTick) => setTimeout(resolveTick, 25));
  }
  return !isAlive(pid);
}

/** Poll until the marker file exists and has content, bounded by `timeoutMs`. */
export async function waitForFile(
  filePath: string,
  timeoutMs = 5_000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, "utf8");
      if (content.length > 0) return content;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 25));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`timed out waiting for ${filePath}`);
}
