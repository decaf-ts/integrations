/**
 * Clean-kill and owner-isolation behavior for the persistent PTY registry.
 *
 * `kill` must terminate the process group, reap it, and remove the session so
 * later calls fail with `PTY_NO_SESSION`. Foreign owners must never observe or
 * control another owner's session and must get the same 404 as an unknown id.
 */
import { jest } from "@jest/globals";

import {
  PtyError,
  PtySessionService,
  createShellPtyBackend,
} from "../../../src/pty";
import { POSIX, captureError, isProcessAlive, pollUntil } from "./helpers";

const OWNER_A = "owner-a";
const OWNER_B = "owner-b";
const describePosix = POSIX ? describe : describe.skip;

jest.setTimeout(30_000);

describePosix("PtySessionService lifecycle", () => {
  let service: PtySessionService;

  beforeEach(() => {
    service = new PtySessionService(createShellPtyBackend());
  });

  afterEach(async () => {
    await service.dispose();
  });

  it("cleanly kills a long-lived process, reaps it, and rejects later access", async () => {
    const spawned = await service.spawn(OWNER_A, {
      argv: ["sleep", "30"],
      name: "sleeper",
    });

    expect(spawned.status.kind).toBe("running");
    expect(typeof spawned.pid).toBe("number");
    expect(service.list(OWNER_A).map((item) => item.sessionId)).toContain(
      spawned.sessionId
    );

    const killed = await service.kill(OWNER_A, spawned.sessionId, "unit test");
    expect(killed).toBe(true);

    expect(
      service.list(OWNER_A).map((item) => item.sessionId)
    ).not.toContain(spawned.sessionId);
    expect(service.list(OWNER_A)).toEqual([]);
    expect(service.hasOwnerActivity(OWNER_A)).toBe(false);

    await pollUntil(
      () => !isProcessAlive(spawned.pid),
      "the killed process group to be reaped"
    );

    const readError = await captureError(() =>
      service.read(OWNER_A, spawned.sessionId, { offset: 0 })
    );
    expect(readError).toBeInstanceOf(PtyError);
    expect((readError as PtyError).ptyCode).toBe("PTY_NO_SESSION");
    expect((readError as PtyError).code).toBe(404);

    const killError = await captureError(() =>
      service.kill(OWNER_A, spawned.sessionId)
    );
    expect(killError).toBeInstanceOf(PtyError);
    expect((killError as PtyError).ptyCode).toBe("PTY_NO_SESSION");
  });

  it("isolates sessions per owner and rejects foreign access with a 404", async () => {
    const spawned = await service.spawn(OWNER_A, { argv: ["cat"] });
    const id = spawned.sessionId;

    expect(service.list(OWNER_B)).toEqual([]);
    expect(service.hasOwnerActivity(OWNER_B)).toBe(false);

    const foreignCalls: Array<[string, () => unknown]> = [
      ["read", () => service.read(OWNER_B, id)],
      ["screen", () => service.screen(OWNER_B, id)],
      ["reconnect", () => service.reconnect(OWNER_B, id)],
      ["snapshot", () => service.snapshot(OWNER_B, id)],
      ["write", () => service.write(OWNER_B, id, "x")],
      ["send", () => service.send(OWNER_B, id, { text: "x" })],
      ["signal", () => service.signal(OWNER_B, id, "SIGINT")],
      ["resize", () => service.resize(OWNER_B, id, 80, 24)],
      ["kill", () => service.kill(OWNER_B, id)],
    ];

    for (const [name, call] of foreignCalls) {
      const error = await captureError(call);
      expect(error).toBeInstanceOf(PtyError);
      expect((error as PtyError).ptyCode).toBe("PTY_FOREIGN_SESSION");
      expect((error as PtyError).code).toBe(404);
      expect((error as Error).message).toContain(id);
      expect(name.length).toBeGreaterThan(0);
    }

    expect(await service.killAll(OWNER_B)).toBe(0);

    // The owning session was never disturbed by the foreign attempts.
    expect(service.list(OWNER_A).map((item) => item.sessionId)).toEqual([id]);
    expect(await service.kill(OWNER_A, id)).toBe(true);
  });
});
