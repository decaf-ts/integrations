/**
 * Interactive output and reconnect/screen recovery for the persistent PTY seam.
 *
 * These cases drive a real child process (no mocked transport): `cat` proves
 * ordered stdin->stdout streaming, and a small bash REPL proves the ANSI screen
 * replays carriage-return rewrites identically through `screen()`/`reconnect()`.
 */
import { jest } from "@jest/globals";

import { PtySessionService, createShellPtyBackend } from "../../../src/pty";
import { POSIX, pollUntil } from "./helpers";

const OWNER = "owner-output";
const describePosix = POSIX ? describe : describe.skip;

jest.setTimeout(30_000);

describePosix("PtySessionService interactive output", () => {
  let service: PtySessionService;

  beforeEach(() => {
    service = new PtySessionService(createShellPtyBackend());
  });

  afterEach(async () => {
    await service.dispose();
  });

  it("streams input echoed by an interactive program into read() and screen()", async () => {
    const spawned = await service.spawn(OWNER, {
      argv: ["cat"],
      name: "cat",
    });
    expect(spawned.status.kind).toBe("running");
    expect(typeof spawned.pid).toBe("number");

    await service.write(OWNER, spawned.sessionId, "hello-pty\n");

    await pollUntil(
      () =>
        service
          .read(OWNER, spawned.sessionId, { offset: 0, count: 50 })
          .text.includes("hello-pty"),
      "cat to echo the written text into scrollback"
    );

    const read = service.read(OWNER, spawned.sessionId, {
      offset: 0,
      count: 50,
    });
    expect(read.text).toContain("hello-pty");
    expect(read.totalLines).toBeGreaterThanOrEqual(1);
    expect(read.lineBegin).toBe(0);
    expect(read.lineEnd).toBeGreaterThanOrEqual(1);

    const screen = service.screen(OWNER, spawned.sessionId);
    expect(screen.screen).toContain("hello-pty");
    expect(screen.lines.join("\n")).toContain("hello-pty");
    expect(screen.status.kind).toBe("running");
  });

  it("replays the rendered screen on screen() and reconnect(), applying CSI control sequences", async () => {
    const spawned = await service.spawn(OWNER, {
      argv: ["/bin/bash", "--noprofile", "--norc"],
    });

    // bash interprets the escapes; `abc\rXY` overwrites the first two columns,
    // so a correct emulator renders the line as `XYc`.
    await service.write(OWNER, spawned.sessionId, "printf 'abc\\rXY\\n'\n");

    await pollUntil(
      () => service.screen(OWNER, spawned.sessionId).screen.includes("XYc"),
      "the carriage-return rewrite to render as XYc"
    );

    const screen = service.screen(OWNER, spawned.sessionId);
    const reconnect = service.reconnect(OWNER, spawned.sessionId);

    expect(screen.screen).toContain("XYc");
    expect(reconnect.screen).toBe(screen.screen);
    expect(reconnect.lines).toEqual(screen.lines);
    expect(reconnect.totalLines).toBe(screen.totalLines);
    expect(reconnect.sequence).toBe(screen.sequence);
    expect(reconnect.status.kind).toBe("running");
  });
});
