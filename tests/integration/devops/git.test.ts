/**
 * @module integrations/tests/integration/devops/git
 * @summary P4-04 local-repository integration coverage for `GitService`.
 * @description Drives the real host `git` binary through `execFile` against
 * temporary directories and a local bare repository — no network. Covers
 * init/add/commit/status/log/currentBranch/branch/checkout/rev-parse/remote
 * plus clone/push/pull through a `file://`-equivalent path remote, and the
 * typed configuration/operation failure mapping.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitError, GitService } from "../../../src/devops/git";

const ROOT = mkdtempSync(join(tmpdir(), "saa2881-git-"));

const IDENTITY = {
  GIT_AUTHOR_NAME: "SAA-2881 Tester",
  GIT_AUTHOR_EMAIL: "tester@example.test",
  GIT_COMMITTER_NAME: "SAA-2881 Tester",
  GIT_COMMITTER_EMAIL: "tester@example.test",
};

/** Creates a service bound to a directory with a deterministic git identity. */
function serviceAt(
  cwd: string,
  env: Record<string, string> = {}
): GitService {
  return new GitService({ cwd, env: { ...IDENTITY, ...env } });
}

/** Runs git directly for test-fixture setup, with the same identity. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...IDENTITY },
    encoding: "utf8",
  }).trim();
}

/** Runs the callback and returns the `GitError.reason` it throws. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return (error as GitError).reason;
  }
  throw new Error("expected the call to throw a GitError");
}

/** Awaits the promise and returns the `GitError.reason` it rejects with. */
async function asyncReasonOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return (error as GitError).reason;
  }
  throw new Error("expected the promise to reject with a GitError");
}

/** Writes a UTF-8 file, creating no intermediate directories. */
function write(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
}

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("GitService guards and error mapping", () => {
  it("requires a working directory", () => {
    expect(reasonOf(() => new GitService({ cwd: "  " }))).toBe(
      "GIT_DIRECTORY_REQUIRED"
    );
  });

  it("requires a URL to clone", async () => {
    const service = serviceAt(ROOT);
    expect(await asyncReasonOf(() => service.clone("   "))).toBe(
      "GIT_URL_REQUIRED"
    );
  });

  it("requires a commit message", async () => {
    const service = serviceAt(ROOT);
    expect(await asyncReasonOf(() => service.commit("  "))).toBe(
      "GIT_MESSAGE_REQUIRED"
    );
  });

  it("requires a ref to check out", async () => {
    const service = serviceAt(ROOT);
    expect(await asyncReasonOf(() => service.checkout(""))).toBe(
      "GIT_REF_REQUIRED"
    );
  });

  it("requires a remote name and URL", async () => {
    const service = serviceAt(ROOT);
    expect(await asyncReasonOf(() => service.remoteAdd("", "x"))).toBe(
      "GIT_REF_REQUIRED"
    );
    expect(
      await asyncReasonOf(() => service.remoteAdd("origin", "  "))
    ).toBe("GIT_URL_REQUIRED");
    expect(await asyncReasonOf(() => service.remoteGetUrl(""))).toBe(
      "GIT_REF_REQUIRED"
    );
  });

  it("maps git failures in a non-repository directory to GIT_OPERATION_FAILED", async () => {
    const notRepo = join(ROOT, "not-a-repo");
    mkdirSync(notRepo, { recursive: true });
    const service = serviceAt(notRepo);
    expect(await service.isRepository()).toBe(false);
    expect(await asyncReasonOf(() => service.status())).toBe(
      "GIT_OPERATION_FAILED"
    );
  });
});

describe("GitService local repository lifecycle", () => {
  it("init → add → commit → status → log → branch → checkout → remote", async () => {
    const work = join(ROOT, "work");
    mkdirSync(work);
    const service = serviceAt(work);

    await service.init({ initialBranch: "main" });
    expect(await service.isRepository()).toBe(true);

    write(join(work, "note.txt"), "hello\n");
    const beforeAdd = await service.status();
    expect(beforeAdd.clean).toBe(false);
    expect(beforeAdd.changes).toContain("?? note.txt");

    await service.add(["."]);
    const committed = await service.commit("initial commit");
    expect(committed.commit).toHaveLength(7);
    expect(committed.summary).toContain("initial commit");

    const afterCommit = await service.status();
    expect(afterCommit.clean).toBe(true);
    expect(afterCommit.changes).toEqual([]);

    const log = await service.log({ limit: 10 });
    expect(log).toHaveLength(1);
    expect(log[0]!.subject).toBe("initial commit");
    expect(log[0]!.author).toBe("SAA-2881 Tester");
    expect(log[0]!.hash).toHaveLength(40);

    expect(await service.currentBranch()).toBe("main");
    const branches = await service.branch();
    expect(branches.current).toBe("main");
    expect(branches.branches).toContain("main");

    await service.checkout("feature", { create: true });
    expect(await service.currentBranch()).toBe("feature");
    expect((await service.branch()).branches).toEqual(
      expect.arrayContaining(["main", "feature"])
    );
    await service.checkout("main");
    expect(await service.currentBranch()).toBe("main");
    expect(await service.revParse("HEAD")).toHaveLength(40);

    await service.remoteAdd("origin", "https://example.test/acme/widgets.git");
    expect(await service.remoteGetUrl("origin")).toBe(
      "https://example.test/acme/widgets.git"
    );
    await service.setRemoteUrl("origin", "https://example.test/acme/other.git");
    expect(await service.remoteGetUrl("origin")).toBe(
      "https://example.test/acme/other.git"
    );
  });
});

describe("GitService known defects", () => {
  // SOURCE DEFECT (reported on SAA-2881): an unborn repository (initialized but
  // with no commits) is not handled. `currentBranch()` runs
  // `git rev-parse --abbrev-ref HEAD`, which exits 128 (ambiguously 'HEAD') even
  // though it prints `main`; and `status()` parses the `--branch` header as
  // `<branch>...<upstream>`, so `## No commits yet on main` becomes the whole
  // branch value. The `core.devops.git` init operation calls both. Kept red as
  // the regression witness until the source is fixed.
  it("handles an initialized repository before its first commit", async () => {
    const unborn = join(ROOT, "unborn");
    mkdirSync(unborn);
    const service = serviceAt(unborn);
    await service.init({ initialBranch: "main" });

    await expect(service.currentBranch()).resolves.toBe("main");
    expect((await service.status()).branch).toBe("main");
  });

  // SOURCE DEFECT (reported on SAA-2881): `remote()` runs plain `git remote`,
  // which prints only remote names; the parser expects `name<TAB>url` lines
  // (the `-v` shape), so `url` is always undefined and the map is empty unless
  // `verbose` is requested. The `core.devops.git` remote operation calls it
  // without `verbose`, so it always returns `{}`.
  it("remote() should map each remote name to its URL without verbose", async () => {
    const remoteRepo = join(ROOT, "remote-map");
    mkdirSync(remoteRepo);
    const service = serviceAt(remoteRepo);
    await service.init({ initialBranch: "main" });
    await service.remoteAdd("origin", "https://example.test/acme/widgets.git");

    expect(await service.remote()).toEqual({
      origin: "https://example.test/acme/widgets.git",
    });
  });
});

describe("GitService clone/push/pull over a local bare repository", () => {
  const bare = join(ROOT, "bare.git");
  const seed = join(ROOT, "seed");
  const clones = join(ROOT, "clones");

  beforeAll(() => {
    execFileSync("git", ["init", "--bare", "-b", "main", bare], {
      env: { ...process.env, ...IDENTITY },
      encoding: "utf8",
    });
    mkdirSync(seed);
    git(seed, ["init", "-b", "main"]);
    write(join(seed, "a.txt"), "one\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "seed commit"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    mkdirSync(clones);
  });

  it("clones from the bare repo and reflects a pushed commit", async () => {
    const parent = serviceAt(clones);
    const cloned = await parent.clone(bare, { directory: "clone" });
    expect(cloned.directory).toBe(join(clones, "clone"));

    const clone = serviceAt(cloned.directory);
    expect(await clone.currentBranch()).toBe("main");
    expect(readFileSync(join(cloned.directory, "a.txt"), "utf8")).toBe("one\n");
    expect((await clone.status()).clean).toBe(true);

    write(join(cloned.directory, "a.txt"), "two\n");
    await clone.add(["."]);
    await clone.commit("second commit");
    await clone.push({ setUpstream: true, branch: "main" });

    const second = await parent.clone(bare, { directory: "clone2" });
    expect(readFileSync(join(second.directory, "a.txt"), "utf8")).toBe("two\n");
  });

  it("pulls a pushed commit from the bare repo", async () => {
    const second = serviceAt(join(clones, "clone2"));
    write(join(clones, "clone2", "a.txt"), "three\n");
    await second.add(["."]);
    await second.commit("third commit");
    await second.push({ branch: "main" });

    const first = serviceAt(join(clones, "clone"));
    await first.pull({ remote: "origin", branch: "main" });
    expect(readFileSync(join(clones, "clone", "a.txt"), "utf8")).toBe("three\n");
    expect((await first.log({ limit: 1 }))[0]!.subject).toBe("third commit");
  });
});
