import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bwrapProfileArgs,
  landlockGrantArgs,
  landlockProfileArgs,
  seatbeltProfileArgs,
} from "../../../src/sandbox/profiles";
import { LocalSandboxProvider } from "../../../src/sandbox/LocalSandboxProvider";
import type { SandboxPolicy } from "../../../src/sandbox/types";

const RO = "read-only" as const;
const RW = "workspace-write" as const;

function containsSequence(argv: readonly string[], sequence: readonly string[]): boolean {
  if (sequence.length === 0) return false;
  for (let start = 0; start <= argv.length - sequence.length; start += 1) {
    let hit = true;
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (argv[start + offset] !== sequence[offset]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

describe("sandbox exit 1: each mode is enforced by its profile and confine output", () => {
  const sandboxDirs: string[] = [];
  const workspaceDirs: string[] = [];

  async function workspace(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-ws-"));
    workspaceDirs.push(dir);
    return dir;
  }

  async function additional(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-extra-"));
    sandboxDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (workspaceDirs.length > 0) {
      await rm(workspaceDirs.pop() as string, { recursive: true, force: true });
    }
    while (sandboxDirs.length > 0) {
      await rm(sandboxDirs.pop() as string, { recursive: true, force: true });
    }
  });

  describe("bwrap profile builder", () => {
    it("read-only binds the filesystem read-only and never binds a writable root", () => {
      const args = bwrapProfileArgs({ mode: RO, workspaceRoot: "/workspace" });
      expect(args).toEqual([
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--unshare-pid",
        "--proc",
        "/proc",
        "--die-with-parent",
      ]);
      expect(args).not.toContain("--bind");
      expect(args).not.toContain("--tmpfs");
    });

    it("workspace-write adds a writable bind for the workspace and extra roots", async () => {
      const workspaceRoot = await workspace();
      const extra = await additional();
      const args = bwrapProfileArgs({
        mode: RW,
        workspaceRoot,
        additionalWritableRoots: [extra],
      });
      expect(containsSequence(args, ["--bind", workspaceRoot, workspaceRoot])).toBe(
        true
      );
      expect(containsSequence(args, ["--bind", extra, extra])).toBe(true);
      expect(containsSequence(args, ["--tmpfs", "/tmp"])).toBe(true);
      expect(args).toContain("--ro-bind");
    });
  });

  describe("landlock profile builder", () => {
    it("read-only grants the root read-only and only /dev/null read-write", () => {
      const args = landlockProfileArgs({ mode: RO, workspaceRoot: "/workspace" });
      expect(args).toEqual(["--ro", "/", "--rw", "/dev/null"]);
      expect(args).not.toContain("/workspace");
    });

    it("workspace-write grants /tmp and the workspace plus extras read-write", async () => {
      const workspaceRoot = await workspace();
      const extra = await additional();
      const args = landlockProfileArgs({
        mode: RW,
        workspaceRoot,
        additionalWritableRoots: [extra],
      });
      expect(containsSequence(args, ["--ro", "/"])).toBe(true);
      expect(containsSequence(args, ["--rw", "/dev/null"])).toBe(true);
      expect(containsSequence(args, ["--rw", "/tmp"])).toBe(true);
      expect(containsSequence(args, ["--rw", workspaceRoot])).toBe(true);
      expect(containsSequence(args, ["--rw", extra])).toBe(true);
    });

    it("landlockGrantArgs maps read-only and read-write grants in order", () => {
      expect(
        landlockGrantArgs({ readOnly: ["/a", "/b"], readWrite: ["/c"] })
      ).toEqual(["--ro", "/a", "--ro", "/b", "--rw", "/c"]);
    });
  });

  describe("seatbelt profile builder", () => {
    it("read-only denies file writes except /dev/null and grants no subpath", () => {
      const args = seatbeltProfileArgs({ mode: RO, workspaceRoot: "/workspace" });
      expect(args[0]).toBe("-p");
      const profile = args[1];
      expect(profile).toContain("(deny file-write*)");
      expect(profile).toContain('(allow file-write* (literal "/dev/null"))');
      expect(profile).not.toContain("(subpath");
    });

    it("workspace-write allows writes under the workspace and temp root", async () => {
      const workspaceRoot = await workspace();
      const extra = await additional();
      const args = seatbeltProfileArgs({
        mode: RW,
        workspaceRoot,
        additionalWritableRoots: [extra],
      });
      const profile = args[1];
      expect(profile).toContain(`(subpath "${workspaceRoot}")`);
      expect(profile).toContain(`(subpath "${extra}")`);
      expect(profile).toContain("(deny file-write*)");
    });
  });

  describe("LocalSandboxProvider.confine per mode", () => {
    async function policy(mode: SandboxPolicy["mode"]): Promise<SandboxPolicy> {
      return { mode, workspaceRoot: await workspace() };
    }

    it("read-only through bwrap carries the read-only profile and no writable bind", async () => {
      const provider = new LocalSandboxProvider();
      provider.internals = { chain: ["bwrap"] };
      const p = await policy(RO);
      const confined = await provider.confine(["echo", "hi"], p);
      expect(confined.argv[0]).toBe("bwrap");
      expect(containsSequence(confined.argv, ["--ro-bind", "/", "/"])).toBe(true);
      expect(confined.argv).not.toContain("--bind");
      expect(containsSequence(confined.argv, ["--", "echo", "hi"])).toBe(true);
      expect(confined.enforcement).toBe("full");
      expect(confined.denialSignatures).toContain("read-only file system");
    });

    it("workspace-write through bwrap adds the writable workspace bind and extra root", async () => {
      const provider = new LocalSandboxProvider();
      provider.internals = { chain: ["bwrap"] };
      const workspaceRoot = await workspace();
      const extra = await additional();
      const confined = await provider.confine(["echo"], {
        mode: RW,
        workspaceRoot,
        additionalWritableRoots: [extra],
      });
      expect(
        containsSequence(confined.argv, ["--bind", workspaceRoot, workspaceRoot])
      ).toBe(true);
      expect(containsSequence(confined.argv, ["--bind", extra, extra])).toBe(true);
    });

    it("workspace-write through landlock adds read-write grants for workspace and /tmp", async () => {
      const provider = new LocalSandboxProvider();
      provider.internals = { chain: ["landlock"], landlockLauncher: "landlock-run" };
      const workspaceRoot = await workspace();
      const confined = await provider.confine(["echo"], {
        mode: RW,
        workspaceRoot,
      });
      expect(confined.argv[0]).toBe("landlock-run");
      expect(containsSequence(confined.argv, ["--ro", "/"])).toBe(true);
      expect(containsSequence(confined.argv, ["--rw", "/dev/null"])).toBe(true);
      expect(containsSequence(confined.argv, ["--rw", "/tmp"])).toBe(true);
      expect(containsSequence(confined.argv, ["--rw", workspaceRoot])).toBe(true);
    });

    it("read-only through seatbelt carries a deny-write profile", async () => {
      const provider = new LocalSandboxProvider();
      provider.internals = { chain: ["seatbelt"], seatbeltExec: "sandbox-exec" };
      const p = await policy(RO);
      const confined = await provider.confine(["echo"], p);
      expect(confined.argv[0]).toBe("sandbox-exec");
      expect(confined.argv[1]).toBe("-p");
      expect(confined.argv[2]).toContain("(deny file-write*)");
      expect(containsSequence(confined.argv, ["--", "echo"])).toBe(true);
    });

    it("danger-full-access passes argv through unconfined", async () => {
      const provider = new LocalSandboxProvider();
      provider.internals = { platform: "freebsd" };
      const workspaceRoot = await workspace();
      const confined = await provider.confine(["echo", "hi"], {
        mode: "danger-full-access",
        workspaceRoot,
      });
      expect(confined.argv).toEqual(["echo", "hi"]);
      expect(confined.enforcement).toBe("full");
      expect(confined.denialSignatures).toEqual([]);
      expect(confined.runnerFailureRules).toEqual([]);
    });
  });

  describe("optional real backend probe", () => {
    const bwrapAvailable =
      spawnSync("bwrap", ["--version"], { stdio: "ignore" }).status === 0;

    (bwrapAvailable ? it : it.skip)(
      "real bwrap denies a write under read-only and permits it under workspace-write",
      async () => {
        const workspaceRoot = await workspace();
        const target = join(workspaceRoot, "probe.txt");
        const readOnly = spawnSync(
          "bwrap",
          [
            ...bwrapProfileArgs({ mode: RO, workspaceRoot }),
            "--",
            "sh",
            "-c",
            `printf x > ${JSON.stringify(target)}`,
          ],
          { encoding: "utf8" }
        );
        expect(readOnly.status).not.toBe(0);
        const workspaceWrite = spawnSync(
          "bwrap",
          [
            ...bwrapProfileArgs({ mode: RW, workspaceRoot }),
            "--",
            "sh",
            "-c",
            `printf x > ${JSON.stringify(target)}`,
          ],
          { encoding: "utf8" }
        );
        expect(workspaceWrite.status).toBe(0);
      }
    );
  });
});
