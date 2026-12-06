import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { SandboxInvalidRootError } from "./errors";
import type { SandboxExecutionPolicy } from "./types";

function additionalRoot(path: string): string {
  if (!isAbsolute(path) || path.includes("\0")) {
    throw new SandboxInvalidRootError(
      path,
      "use an absolute execution-world path without NUL bytes"
    );
  }
  let physical: string;
  let directory: boolean;
  try {
    physical = realpathSync.native(path);
    directory = statSync(physical).isDirectory();
  } catch (error) {
    throw new SandboxInvalidRootError(
      path,
      `cannot read the directory: ${String(error)}`
    );
  }
  if (!directory) {
    throw new SandboxInvalidRootError(path, "expected an existing directory");
  }
  if (relative(path, physical) !== "") {
    throw new SandboxInvalidRootError(
      path,
      `use the physical directory path ${JSON.stringify(physical)}; symlinked grants are not supported`
    );
  }
  return physical;
}

export function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export function workspaceWritableRoots(
  policy: SandboxExecutionPolicy
): string[] {
  if (policy.mode !== "workspace-write") return [];
  const additional = (policy.additionalWritableRoots ?? []).map(additionalRoot);
  const workspace = isAbsolute(policy.workspaceRoot)
    ? canonicalPath(policy.workspaceRoot)
    : policy.workspaceRoot;
  return [...new Set([workspace, ...additional])];
}

export function writableRoots(policy: SandboxExecutionPolicy): string[] {
  if (policy.mode !== "workspace-write") return [];
  return [
    ...new Set([
      ...workspaceWritableRoots(policy),
      canonicalPath("/tmp"),
      canonicalPath(tmpdir()),
    ]),
  ];
}

export function assertPolicyRoot(path: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new SandboxInvalidRootError(
      String(path),
      "the workspace root must be a non-empty absolute path",
      "sandbox workspace root"
    );
  }
  if (!isAbsolute(path) || path.includes("\0")) {
    throw new SandboxInvalidRootError(
      path,
      "the sandbox workspace root must be an absolute execution-world path without NUL bytes",
      "sandbox workspace root"
    );
  }
  return path;
}
