/**
 * @module integrations/tests/unit/devops/ssh
 * @summary P4-04 unit coverage for the optional-`ssh2` `SshService`.
 * @description The optional `ssh2` peer is replaced with
 * `jest.unstable_mockModule` so every case runs without a network or a live
 * sshd: configuration/command guards, connection error mapping, output
 * bounding/truncation, command timeout, cwd/env composition, and connection
 * lifecycle. The real `ssh2` transport is never exercised here — a live leg
 * belongs to a booted sshd (see the as-graph node live-skip case).
 */
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { EventEmitter } from "node:events";

interface SshMockState {
  connectCalls: Record<string, unknown>[];
  execCalls: { command: string; options: Record<string, unknown> }[];
  endCalls: number;
  connectError?: Error;
  execStartError?: Error;
  hang: boolean;
  stdoutChunks: (Buffer | string)[];
  stderrChunks: (Buffer | string)[];
  exitCode: number | null;
  signal?: string;
}

const mockSshState: SshMockState = {
  connectCalls: [],
  execCalls: [],
  endCalls: 0,
  hang: false,
  stdoutChunks: [],
  stderrChunks: [],
  exitCode: 0,
};

/** Minimal `ssh2.Client` stand-in driven by {@link mockSshState}. */
class FakeSshClient extends EventEmitter {
  connect(config: Record<string, unknown>): void {
    mockSshState.connectCalls.push(config);
    if (mockSshState.connectError) {
      queueMicrotask(() => this.emit("error", mockSshState.connectError));
      return;
    }
    queueMicrotask(() => this.emit("ready"));
  }

  exec(
    command: string,
    options: Record<string, unknown>,
    callback: (error: Error | null, stream?: EventEmitter) => void
  ): void {
    mockSshState.execCalls.push({ command, options });
    if (mockSshState.execStartError) {
      callback(mockSshState.execStartError);
      return;
    }
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
    });
    callback(null, stream);
    if (mockSshState.hang) return;
    queueMicrotask(() => {
      for (const chunk of mockSshState.stdoutChunks) stream.emit("data", chunk);
      for (const chunk of mockSshState.stderrChunks) {
        stream.stderr.emit("data", chunk);
      }
      stream.emit("close", mockSshState.exitCode, mockSshState.signal);
    });
  }

  end(): void {
    mockSshState.endCalls += 1;
    this.emit("close");
  }

  destroy(): void {
    this.end();
  }
}

jest.unstable_mockModule("ssh2", () => ({ Client: FakeSshClient }));

type SshModule = typeof import("../../../src/devops/ssh");
type SshServiceConstructor = SshModule["SshService"];
type SshErrorConstructor = SshModule["SshError"];

let SshService: SshServiceConstructor;
let SshError: SshErrorConstructor;

function resetMock(): void {
  mockSshState.connectCalls = [];
  mockSshState.execCalls = [];
  mockSshState.endCalls = 0;
  mockSshState.connectError = undefined;
  mockSshState.execStartError = undefined;
  mockSshState.hang = false;
  mockSshState.stdoutChunks = [];
  mockSshState.stderrChunks = [];
  mockSshState.exitCode = 0;
  mockSshState.signal = undefined;
}

/** Runs the callback and returns the `SshError.reason` it throws. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SshError);
    return (error as InstanceType<SshErrorConstructor>).reason;
  }
  throw new Error("expected the call to throw an SshError");
}

/** Awaits the promise and returns the `SshError.reason` it rejects with. */
async function asyncReasonOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(SshError);
    return (error as InstanceType<SshErrorConstructor>).reason;
  }
  throw new Error("expected the promise to reject with an SshError");
}

describe("SshService guards (no network)", () => {
  beforeEach(async () => {
    resetMock();
    ({ SshService, SshError } = (await import("../../../src/devops/ssh")) as SshModule);
  });

  it("requires a host and username at construction", () => {
    expect(reasonOf(() => new SshService({ username: "ada" } as never))).toBe(
      "SSH_CONFIG_REQUIRED"
    );
    expect(reasonOf(() => new SshService({ host: "example.test" } as never))).toBe(
      "SSH_CONFIG_REQUIRED"
    );
    expect(mockSshState.connectCalls).toHaveLength(0);
  });

  it("requires a command before connecting", async () => {
    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    // The service-level required-string guard uses SSH_CONFIG_REQUIRED for any
    // missing field (`field: "command"`); the as-graph node adds the dedicated
    // GRAPH_SSH_COMMAND_REQUIRED check before it reaches the service.
    expect(await asyncReasonOf(() => service.exec("   "))).toBe(
      "SSH_CONFIG_REQUIRED"
    );
    expect(mockSshState.connectCalls).toHaveLength(0);
    expect(mockSshState.execCalls).toHaveLength(0);
  });

  it("fails closed when no password or private key is configured", async () => {
    const service = new SshService({ host: "example.test", username: "ada" });
    expect(await asyncReasonOf(() => service.execute("uname"))).toBe(
      "SSH_CONNECTION_FAILED"
    );
    // The client was constructed but never asked to connect.
    expect(mockSshState.connectCalls).toHaveLength(0);
  });
});

describe("SshService execution (fake ssh2 transport)", () => {
  beforeEach(async () => {
    resetMock();
    ({ SshService, SshError } = (await import("../../../src/devops/ssh")) as SshModule);
  });

  it("runs a command and captures stdout/stderr/exit code", async () => {
    mockSshState.stdoutChunks = ["Hello ", Buffer.from("Ada\n")];
    mockSshState.stderrChunks = ["warn\n"];
    mockSshState.exitCode = 0;

    const service = new SshService({
      host: "example.test",
      port: 2222,
      username: "ada",
      password: "secret",
      hostFingerprint: "AA:BB",
    });
    const result = await service.execute("printf 'Hello Ada'", {
      cwd: "/tmp/work dir",
      env: { FOO: "bar" },
    });

    expect(result).toEqual({
      stdout: "Hello Ada\n",
      stderr: "warn\n",
      code: 0,
      signal: undefined,
      truncated: false,
    });
    expect(mockSshState.connectCalls).toHaveLength(1);
    expect(mockSshState.connectCalls[0]).toMatchObject({
      host: "example.test",
      port: 2222,
      username: "ada",
      password: "secret",
      hostHash: "sha256",
    });
    expect(typeof mockSshState.connectCalls[0]!.hostVerifier).toBe("function");
    expect(mockSshState.execCalls).toHaveLength(1);
    expect(mockSshState.execCalls[0]!.command).toBe(
      "cd -- '/tmp/work dir' && printf 'Hello Ada'"
    );
    expect(mockSshState.execCalls[0]!.options).toEqual({
      env: { FOO: "bar" },
    });
    // execute() always closes the connection.
    expect(mockSshState.endCalls).toBe(1);
  });

  it("single-quote escapes the cwd (no shell injection)", async () => {
    const service = new SshService({
      host: "example.test",
      username: "ada",
      privateKey: "KEY",
    });
    await service.execute("pwd", { cwd: "/tmp/it's" });
    expect(mockSshState.execCalls[0]!.command).toBe(
      "cd -- '/tmp/it'\\''s' && pwd"
    );
  });

  it("bounds and flags stdout/stderr truncation", async () => {
    mockSshState.stdoutChunks = [Buffer.from("abcdefgh")];
    mockSshState.stderrChunks = ["xyz"];

    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    const stdoutOnly = await service.execute("big", { maxOutputBytes: 4 });
    expect(stdoutOnly.stdout).toBe("abcd");
    expect(stdoutOnly.stderr).toBe("xyz");
    expect(stdoutOnly.truncated).toBe(true);

    resetMock();
    mockSshState.stdoutChunks = ["a"];
    mockSshState.stderrChunks = ["xyz"];
    const stderrOnly = await service.execute("big", { maxOutputBytes: 2 });
    expect(stderrOnly.stdout).toBe("a");
    expect(stderrOnly.stderr).toBe("xy");
    expect(stderrOnly.truncated).toBe(true);
  });

  it("maps a command timeout to SSH_TIMEOUT", async () => {
    mockSshState.hang = true;
    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    expect(
      await asyncReasonOf(() => service.execute("sleep 60", { timeoutMs: 20 }))
    ).toBe("SSH_TIMEOUT");
    expect(mockSshState.endCalls).toBe(1);
  });

  it("maps a stream start failure to SSH_COMMAND_FAILED", async () => {
    mockSshState.execStartError = new Error("exec unavailable");
    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    expect(await asyncReasonOf(() => service.execute("uname"))).toBe(
      "SSH_COMMAND_FAILED"
    );
  });

  it("maps a connection error to SSH_CONNECTION_FAILED", async () => {
    mockSshState.connectError = new Error("connection refused");
    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    expect(await asyncReasonOf(() => service.execute("uname"))).toBe(
      "SSH_CONNECTION_FAILED"
    );
  });

  it("returns code/signal when the remote process is signalled", async () => {
    mockSshState.exitCode = null;
    mockSshState.signal = "SIGKILL";
    const service = new SshService({
      host: "example.test",
      username: "ada",
      password: "secret",
    });
    const result = await service.execute("kill -9 $$");
    expect(result.code).toBeNull();
    expect(result.signal).toBe("SIGKILL");
  });
});
