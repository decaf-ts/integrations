import { jest } from "@jest/globals";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "../../../src/sandbox/LocalSandboxProvider";
import {
  SANDBOX_UNAVAILABLE,
  SandboxUnavailableError,
  isSandboxUnavailable,
} from "../../../src/sandbox/errors";

describe("sandbox exit 2: fail-closed when no backend is usable", () => {
  let workspaceRoot: string;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), "sandbox-unavailable-"));
  });

  afterEach(async () => {
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it("rejects confine with SANDBOX_UNAVAILABLE when every linux probe fails", async () => {
    const bwrapProbe = jest.fn(() => false);
    const landlockProbe = jest.fn(() => "unusable" as const);
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "linux",
      probeBwrap: bwrapProbe,
      probeLandlock: landlockProbe,
    };

    let captured: unknown;
    try {
      await provider.confine(["echo", "hi"], {
        mode: "read-only",
        workspaceRoot,
      });
      throw new Error("confine unexpectedly resolved");
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(SandboxUnavailableError);
    const unavailable = captured as SandboxUnavailableError;
    expect(unavailable.sandboxCode).toBe(SANDBOX_UNAVAILABLE);
    expect(unavailable.mode).toBe("read-only");
    expect(unavailable.message).toContain(SANDBOX_UNAVAILABLE);
    expect(unavailable.message).toContain("refusing to run the command unconfined");
    expect(isSandboxUnavailable(unavailable)).toBe(true);
    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledTimes(1);
  });

  it("caches the unavailable verdict so later calls do not re-probe", async () => {
    const bwrapProbe = jest.fn(() => false);
    const landlockProbe = jest.fn(() => "unusable" as const);
    const provider = new LocalSandboxProvider();
    provider.internals = {
      platform: "linux",
      probeBwrap: bwrapProbe,
      probeLandlock: landlockProbe,
    };

    await expect(
      provider.confine(["echo"], { mode: "read-only", workspaceRoot })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledTimes(1);

    await expect(
      provider.confine(["echo"], { mode: "workspace-write", workspaceRoot })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledTimes(1);

    await expect(
      provider.confine(["echo"], { mode: "read-only", workspaceRoot })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(bwrapProbe).toHaveBeenCalledTimes(1);
    expect(landlockProbe).toHaveBeenCalledTimes(1);
  });

  it("fails closed on an unknown platform with no chain", async () => {
    const provider = new LocalSandboxProvider();
    provider.internals = { platform: "freebsd" };

    let captured: unknown;
    try {
      await provider.confine(["echo"], { mode: "read-only", workspaceRoot });
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(SandboxUnavailableError);
    expect((captured as SandboxUnavailableError).sandboxCode).toBe(
      SANDBOX_UNAVAILABLE
    );
    expect(isSandboxUnavailable(captured)).toBe(true);
  });
});
