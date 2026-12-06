import { jest } from "@jest/globals";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "../../../src/sandbox/LocalSandboxProvider";
import {
  SandboxInvalidRootError,
  SandboxUnavailableError,
} from "../../../src/sandbox/errors";

function containsSequence(argv: readonly string[], sequence: readonly string[]): boolean {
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

describe("sandbox exit 3: platform fallbacks, operator override and writable roots", () => {
  const dirs: string[] = [];

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop() as string, { recursive: true, force: true });
    }
  });

  it("linux probes bwrap first and falls back to landlock when the bwrap probe fails", async () => {
    const bwrapProbe = jest.fn(() => false);
    const landlockProbe = jest.fn(() => "full" as const);
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "linux",
      probeBwrap: bwrapProbe,
      probeLandlock: landlockProbe,
      landlockLauncher: "landlock-run",
    };
    const workspaceRoot = await tempDir("sandbox-fallback-");

    const confined = await provider.confine(["echo"], {
      mode: "read-only",
      workspaceRoot,
    });

    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledWith("landlock-run");
    expect(confined.argv[0]).toBe("landlock-run");
    expect(containsSequence(confined.argv, ["--ro", "/"])).toBe(true);
  });

  it("linux uses bwrap when its probe succeeds and does not probe landlock", async () => {
    const bwrapProbe = jest.fn(() => true);
    const landlockProbe = jest.fn(() => "full" as const);
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "linux",
      probeBwrap: bwrapProbe,
      probeLandlock: landlockProbe,
    };
    const workspaceRoot = await tempDir("sandbox-bwrap-");

    const confined = await provider.confine(["echo"], {
      mode: "read-only",
      workspaceRoot,
    });

    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).not.toHaveBeenCalled();
    expect(confined.argv[0]).toBe("bwrap");
  });

  it("darwin selects its sole sandbox-exec candidate without probing", async () => {
    const seatbeltProbe = jest.fn(() => false);
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "darwin",
      probeSeatbelt: seatbeltProbe,
      seatbeltExec: "sandbox-exec",
    };
    const workspaceRoot = await tempDir("sandbox-darwin-");

    const confined = await provider.confine(["echo"], {
      mode: "read-only",
      workspaceRoot,
    });

    expect(seatbeltProbe).not.toHaveBeenCalled();
    expect(confined.argv[0]).toBe("sandbox-exec");
    expect(confined.argv[1]).toBe("-p");
  });

  it("win32 selects the configured ACL runner as partial enforcement", async () => {
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "win32",
      windowsAclRunnerArgs: ["windows-acl-run"],
    };
    const workspaceRoot = await tempDir("sandbox-win32-");

    const confined = await provider.confine(["echo"], {
      mode: "workspace-write",
      workspaceRoot,
    });

    expect(confined.argv[0]).toBe("windows-acl-run");
    expect(containsSequence(confined.argv, ["--workspace", workspaceRoot])).toBe(
      true
    );
    expect(containsSequence(confined.argv, ["--temp", tmpdir()])).toBe(true);
    expect(containsSequence(confined.argv, ["--mode", "workspace-write"])).toBe(
      true
    );
    expect(confined.enforcement).toBe("partial");
    expect(containsSequence(confined.argv, ["--", "echo"])).toBe(true);
  });

  it("win32 fails closed when no ACL runner is configured", async () => {
    const provider = new LocalSandboxProvider();
    provider.internals = { platform: "win32" };
    const workspaceRoot = await tempDir("sandbox-win32-missing-");

    await expect(
      provider.confine(["echo"], { mode: "read-only", workspaceRoot })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("an unknown platform fails closed", async () => {
    const provider = new LocalSandboxProvider();
    provider.internals = { platform: "plan9" };
    const workspaceRoot = await tempDir("sandbox-plan9-");

    await expect(
      provider.confine(["echo"], { mode: "read-only", workspaceRoot })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("an operator runnerCommand overrides the platform chain", async () => {
    const provider = new LocalSandboxProvider({
      runnerCommand: ["my-sandbox"],
      runnerFailureSignatures: ["my-sandbox: "],
    });
    provider.internals = { platform: "darwin" };
    const workspaceRoot = await tempDir("sandbox-operator-");

    const confined = await provider.confine(["echo", "hi"], {
      mode: "read-only",
      workspaceRoot,
    });

    expect(confined.argv[0]).toBe("my-sandbox");
    expect(confined.argv).not.toContain("sandbox-exec");
    expect(containsSequence(confined.argv, ["--ro-bind", "/", "/"])).toBe(true);
    expect(containsSequence(confined.argv, ["--", "echo", "hi"])).toBe(true);
    expect(confined.enforcement).toBe("full");
    expect(confined.runnerFailureRules[0].fatalSignatures).toEqual([
      "my-sandbox: ",
    ]);
  });

  it("workspace-write grants extra writable roots across bwrap and landlock", async () => {
    const workspaceRoot = await tempDir("sandbox-rw-ws-");
    const extra = await tempDir("sandbox-rw-extra-");

    const bwrap = new LocalSandboxProvider();
    bwrap.internals = { chain: ["bwrap"] };
    const bwrapConfined = await bwrap.confine(["echo"], {
      mode: "workspace-write",
      workspaceRoot,
      additionalWritableRoots: [extra],
    });
    expect(
      containsSequence(bwrapConfined.argv, ["--bind", extra, extra])
    ).toBe(true);

    const landlock = new LocalSandboxProvider();
    landlock.internals = { chain: ["landlock"], landlockLauncher: "landlock-run" };
    const landlockConfined = await landlock.confine(["echo"], {
      mode: "workspace-write",
      workspaceRoot,
      additionalWritableRoots: [extra],
    });
    expect(containsSequence(landlockConfined.argv, ["--rw", extra])).toBe(true);
  });

  it("read-only ignores additional writable roots", async () => {
    const workspaceRoot = await tempDir("sandbox-ro-ws-");
    const extra = await tempDir("sandbox-ro-extra-");

    const bwrap = new LocalSandboxProvider();
    bwrap.internals = { chain: ["bwrap"] };
    const bwrapConfined = await bwrap.confine(["echo"], {
      mode: "read-only",
      workspaceRoot,
      additionalWritableRoots: [extra],
    });
    expect(bwrapConfined.argv).not.toContain("--bind");
    expect(bwrapConfined.argv).not.toContain(extra);

    const landlock = new LocalSandboxProvider();
    landlock.internals = { chain: ["landlock"], landlockLauncher: "landlock-run" };
    const landlockConfined = await landlock.confine(["echo"], {
      mode: "read-only",
      workspaceRoot,
      additionalWritableRoots: [extra],
    });
    expect(landlockConfined.argv).not.toContain(extra);
  });

  it("rejects a relative extra writable root in workspace-write", async () => {
    const workspaceRoot = await tempDir("sandbox-bad-root-");
    const provider = new LocalSandboxProvider();
    provider.internals = { chain: ["bwrap"] };

    await expect(
      provider.confine(["echo"], {
        mode: "workspace-write",
        workspaceRoot,
        additionalWritableRoots: ["relative/root"],
      })
    ).rejects.toBeInstanceOf(SandboxInvalidRootError);
  });

  it("rejects a non-existent extra writable root in workspace-write", async () => {
    const workspaceRoot = await tempDir("sandbox-missing-root-");
    const provider = new LocalSandboxProvider();
    provider.internals = { chain: ["bwrap"] };

    await expect(
      provider.confine(["echo"], {
        mode: "workspace-write",
        workspaceRoot,
        additionalWritableRoots: [join(workspaceRoot, "does-not-exist")],
      })
    ).rejects.toBeInstanceOf(SandboxInvalidRootError);
  });
});
