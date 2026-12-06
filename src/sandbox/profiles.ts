import { workspaceWritableRoots, writableRoots } from "./roots";
import type { SandboxPolicy } from "./types";

export function bwrapProfileArgs(policy: SandboxPolicy): string[] {
  const args = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--die-with-parent",
  ];
  if (policy.mode === "workspace-write") {
    args.push("--tmpfs", "/tmp");
    for (const root of workspaceWritableRoots(policy)) {
      args.push("--bind", root, root);
    }
  }
  return args;
}

export interface LandlockGrantArgsInput {
  readOnly: readonly string[];
  readWrite: readonly string[];
}

export function landlockGrantArgs(input: LandlockGrantArgsInput): string[] {
  const args: string[] = [];
  for (const path of input.readOnly) args.push("--ro", path);
  for (const path of input.readWrite) args.push("--rw", path);
  return args;
}

export function landlockProfileArgs(policy: SandboxPolicy): string[] {
  const readWrite = ["/dev/null"];
  if (policy.mode === "workspace-write") {
    readWrite.push("/tmp", ...workspaceWritableRoots(policy));
  }
  return landlockGrantArgs({ readOnly: ["/"], readWrite });
}

function sbplString(path: string): string {
  return `"${path.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`;
}

export function seatbeltProfileArgs(policy: SandboxPolicy): string[] {
  const forms = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (literal ${sbplString("/dev/null")}))`,
  ];
  const roots = writableRoots(policy);
  if (roots.length > 0) {
    forms.push(
      `(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(" ")})`
    );
  }
  return ["-p", forms.join(" ")];
}
